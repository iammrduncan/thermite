import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { runLiveSubject } from "@thermite/core/bus";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import {
  type AttributedHarnessEvent,
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type HarnessSession,
  type HarnessSessionSpec,
  type WallPlugin,
  type Zone,
} from "@thermite/core/plugin";
import { createLibfxHarnessPlugin } from "@thermite/harness-libfx";
import {
  bootControlRuntime,
  createCampaignEngine,
  createControlRecord,
  createControlServer,
  createWorktreeManager,
  DEFAULT_LIVE_BUFFER_MAX_BYTES,
  DEFAULT_LIVE_BUFFER_MAX_NON_TURN_BYTES,
  DEFAULT_LIVE_BUFFER_MAX_TURNS,
  migrateControlDb,
  RunLiveBuffer,
  type RunLiveSnapshot,
  RunSteeringRegistry,
  registerDefaultJudge,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createMockGitPreflightCache } from "./helpers/git-preflight-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_AA_BLOCKS = [
  { a1: [10.0, 10.1, 9.9, 10.0], a2: [10.0, 10.05, 9.95, 10.0] },
  { a1: [10.0, 10.02, 9.98, 10.0], a2: [10.01, 9.99, 10.0, 10.0] },
  { a1: [10.0, 10.01, 9.99, 10.0], a2: [10.0, 10.0, 10.0, 10.0] },
] as const;

const SAMPLE_YAML = [
  "name: steer-test",
  "mode: hill_climb",
  "repo: https://example.test/steer.git",
  "device: cpu",
  "editable_paths: [kernel.c]",
  'build: "echo ok"',
  'run: "echo 1.0"',
  "score:",
  "  metric: gflops",
  "  direction: max",
].join("\n");

function sseResponse(chunks: readonly string[]): Response {
  const body = `${chunks.map((c) => `data: ${c}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function makeChatSse(parts: readonly { content?: string; reasoning?: string }[]): Response {
  const chunks = parts.map((p) =>
    JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            ...(p.content !== undefined ? { content: p.content } : {}),
            ...(p.reasoning !== undefined ? { reasoning_content: p.reasoning } : {}),
          },
          finish_reason: null,
        },
      ],
    }),
  );
  chunks.push(
    JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    }),
  );
  return sseResponse(chunks);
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

async function initSampleBareMirror(rootDir: string, repoId: string): Promise<string> {
  const srcDir = join(rootDir, `${repoId}-src`);
  const mirrorDir = join(rootDir, "mirrors", `${repoId}.git`);
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Thermite Test",
    GIT_AUTHOR_EMAIL: "test@thermite.local",
    GIT_COMMITTER_NAME: "Thermite Test",
    GIT_COMMITTER_EMAIL: "test@thermite.local",
  };
  await execFileAsync("git", ["init", srcDir], { env: gitEnv });
  await writeFile(join(srcDir, "kernel.c"), "int main(void) { return 0; }\n", "utf8");
  await execFileAsync("git", ["-C", srcDir, "add", "kernel.c"], { env: gitEnv });
  await execFileAsync("git", ["-C", srcDir, "commit", "-m", "initial"], { env: gitEnv });
  await execFileAsync("git", ["clone", "--bare", srcDir, mirrorDir], { env: gitEnv });
  return mirrorDir;
}

function createNoopWall(): WallPlugin {
  return {
    id: "wall-test",
    version: "1.0.0",
    capabilities: {
      boundary: "app",
      localShell: false,
      externalCli: false,
      networkProxy: false,
    },
    async probeAvailable() {
      return { ok: true };
    },
    async selfTest() {
      return {
        ok: true,
        wallId: "wall-test",
        boundary: "app",
        probes: {},
        skipped: [],
      };
    },
    async createZone(spec): Promise<Zone> {
      return {
        id: `z-${spec.laneId}`,
        workspaceDir: spec.workspaceDir,
        async readFile() {
          return "";
        },
        async writeFile() {},
        async editFile() {
          return 1;
        },
        async listFiles() {
          return ["kernel.c"];
        },
        async searchFiles() {
          return [];
        },
        async destroy() {},
      };
    },
  };
}

test("harness-libfx stamps { sessionId, role, laneId, attemptId } on concurrent forwarded live events", async () => {
  const forwarded: Array<{ subject: string; event: AttributedHarnessEvent }> = [];
  const plugin = createLibfxHarnessPlugin({
    runId: "run_attr_1",
    onLiveEvent(subject, event) {
      forwarded.push({ subject, event });
    },
    async fetch(_url, init) {
      const body = JSON.parse(String(init.body ?? "{}")) as {
        messages?: Array<{ content?: unknown }>;
      };
      const text = JSON.stringify(body.messages ?? []);
      if (text.includes("lane-1-prompt")) {
        return makeChatSse([{ reasoning: "thinking-1" }, { content: "answer-1" }]);
      }
      if (text.includes("lane-2-prompt")) {
        return makeChatSse([{ reasoning: "thinking-2" }, { content: "answer-2" }]);
      }
      return makeChatSse([{ content: "advisor-note" }]);
    },
  });

  const makeSpec = (
    sessionId: string,
    role: HarnessSessionSpec["role"],
    laneId: string,
    attemptId?: string,
  ): HarnessSessionSpec => ({
    sessionId,
    role,
    laneId,
    ...(attemptId ? { attemptId } : {}),
    model: { id: "test-model" },
    provider: {
      id: "local",
      authKind: "local_http",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1:11434/v1",
    },
    instructions: `System for ${sessionId}`,
    credentials: async () => ({ apiKey: "test-key" }),
    tools: [],
  });

  const [s1, s2, sAdv] = await Promise.all([
    plugin.openSession(makeSpec("sess-lane-1", "worker", "lane-1", "att-1")),
    plugin.openSession(makeSpec("sess-lane-2", "worker", "lane-2", "att-2")),
    plugin.openSession(makeSpec("sess-adv-1", "advisor", "advisor", "att-1")),
  ]);

  const drain = async (sess: HarnessSession, prompt: string) => {
    const out: HarnessEvent[] = [];
    for await (const ev of sess.runTurn(prompt)) out.push(ev);
    return out;
  };

  try {
    const [e1, e2, eAdv] = await Promise.all([
      drain(s1, "lane-1-prompt"),
      drain(s2, "lane-2-prompt"),
      drain(sAdv, "advisor-prompt"),
    ]);

    // Raw yielded events remain clean backward-compatible HarnessEvents
    assert.deepEqual(
      e1.find((e) => e.type === "turn_end"),
      { type: "turn_end", stopReason: "end_turn" },
    );
    assert.ok(e2.some((e) => e.type === "text_delta" && e.delta.includes("answer-2")));
    assert.ok(eAdv.some((e) => e.type === "text_delta" && e.delta.includes("advisor-note")));

    const expectedSubject = runLiveSubject("run_attr_1", "harness");
    assert.ok(forwarded.length >= e1.length + e2.length + eAdv.length);
    assert.ok(forwarded.every((f) => f.subject === expectedSubject));

    const bySession = new Map<string, AttributedHarnessEvent[]>();
    for (const { event } of forwarded) {
      assert.ok(event.sessionId, "Every live event must carry sessionId");
      assert.ok(event.role, "Every live event must carry role");
      const list = bySession.get(event.sessionId) ?? [];
      list.push(event);
      bySession.set(event.sessionId, list);
    }

    const f1 = bySession.get(s1.sessionId) ?? [];
    const f2 = bySession.get(s2.sessionId) ?? [];
    const fAdv = bySession.get(sAdv.sessionId) ?? [];

    assert.ok(
      f1.length > 0 &&
        f1.every((e) => e.role === "worker" && e.laneId === "lane-1" && e.attemptId === "att-1"),
    );
    assert.ok(
      f2.length > 0 &&
        f2.every((e) => e.role === "worker" && e.laneId === "lane-2" && e.attemptId === "att-2"),
    );
    assert.ok(
      fAdv.length > 0 &&
        fAdv.every(
          (e) => e.role === "advisor" && e.laneId === "advisor" && e.attemptId === "att-1",
        ),
    );
    assert.ok(f1.some((e) => e.type === "text_delta" && e.delta.includes("answer-1")));
    assert.ok(f2.some((e) => e.type === "text_delta" && e.delta.includes("answer-2")));
  } finally {
    await Promise.all([s1.close(), s2.close(), sAdv.close()]);
  }
});

test("RunSteeringRegistry + scheduler: live steer, idle queue, All lanes broadcast, paused queue, single-turn consumption, and 409 on terminal runs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-steer-sched-"));
  const sql = await createTestPgSql();
  const registry = new RunSteeringRegistry();

  try {
    await migrateControlDb(sql);
    await initSampleBareMirror(dir, "steer-repo");
    const worktrees = createWorktreeManager({
      mirrorsDir: join(dir, "mirrors"),
      worktreesDir: join(dir, "worktrees"),
    });
    const record = await createControlRecord({ sql });
    const pluginHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
    });
    await registerDefaultJudge(pluginHost, { aaBlocks: DEFAULT_AA_BLOCKS });

    await record.dispatch({
      type: "machine.enrolled",
      machineId: "m-1",
      wallPlugin: "wall-test",
      wallVersion: "1.0.0",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU 0", cpuCores: 4 }],
    });
    await record.dispatch({
      type: "machine.wall_checked",
      machineId: "m-1",
      passed: true,
      proofDigest: "a".repeat(64),
      detail: "ok",
    });
    await record.dispatch({
      type: "run.created",
      runId: "run_steer_1",
      campaignId: "cmp_1",
      mode: "hill_climb",
      config: { mode: "hill_climb", live: true, gitPolicy: { onChampion: "none" } },
    });

    // Track opened specs and live steers received per lane
    const receivedInstructions: Array<{
      laneId?: string;
      attemptId?: string;
      instructions: string;
    }> = [];
    const liveSteersByLane = new Map<string, string[]>();
    const gateByLane = new Map<
      string,
      { opened: Promise<void>; resolveOpen: () => void; release: () => void }
    >();

    const makeGate = (laneId: string) => {
      let resolveOpen!: () => void;
      let release!: () => void;
      const opened = new Promise<void>((r) => {
        resolveOpen = r;
      });
      const hold = new Promise<void>((r) => {
        release = r;
      });
      gateByLane.set(laneId, { opened, resolveOpen, release });
      return { opened, release, hold };
    };

    const harness: HarnessPlugin = {
      id: "mock-steer",
      name: "mock-steer",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "live",
        durableResume: false,
        interactiveTerminal: false,
        supportsResearch: true,
        compactionControl: "native_only",
      },
      supportsAuth: () => true,
      async openSession(spec): Promise<HarnessSession> {
        receivedInstructions.push({
          laneId: spec.laneId,
          attemptId: spec.attemptId,
          instructions: spec.instructions,
        });
        const lane = spec.laneId ?? "unknown";
        const gate = gateByLane.get(lane);
        return {
          sessionId: spec.sessionId,
          runTurn() {
            return (async function* () {
              gate?.resolveOpen();
              if (gate) {
                const hold = new Promise<void>((r) => {
                  const prev = gate.release;
                  gate.release = () => {
                    prev();
                    r();
                  };
                });
                await hold;
              }
              if (spec.workspaceDir) {
                await writeFile(
                  join(spec.workspaceDir, "kernel.c"),
                  `// ${spec.attemptId}\nint main(void) { return 0; }\n`,
                  "utf8",
                );
              }
              yield { type: "text_delta", delta: `done ${spec.attemptId}` } as HarnessEvent;
              yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
            })();
          },
          async steer(text) {
            const list = liveSteersByLane.get(lane) ?? [];
            list.push(text);
            liveSteersByLane.set(lane, list);
            return { id: `st_${list.length}`, mode: "live" as const };
          },
          async cancel() {},
          async close() {},
        };
      },
    };

    const engine = createCampaignEngine({
      record,
      pluginHost,
      harness,
      wall: createNoopWall(),
      worktrees,
      runJob: async () => ({ outcome: "ok", metrics: { primary: 1.0 } }),
      modelConfig: {
        model: { id: "m" },
        provider: { id: "p", authKind: "local_http", apiShape: "openai_chat" },
        credentials: async () => ({ apiKey: "k" }),
      },
      scratchRoot: join(dir, "scratch"),
      steering: registry,
    });

    const runAttempt = (laneId: string, attemptId: string) =>
      engine.runHillClimbAttempt({
        runId: "run_steer_1",
        laneId,
        attemptId,
        repoId: "steer-repo",
        machineId: "m-1",
        snapshotDir: join(dir, "snap"),
        instructions: "Base instructions",
        prompt: "Optimize kernel.c",
        blocks: 1,
      });

    // 1. Start lane-1 active while lane-2 is idle
    const g1 = makeGate("lane-1");
    const lane1Promise = runAttempt("lane-1", "att-1");
    await g1.opened;

    // 1a. Targeted steer on active lane-1 -> delivered LIVE
    const rLive = await registry.steer({
      runId: "run_steer_1",
      laneId: "lane-1",
      data: "Focus on loop tiling",
      actor: "owner:alice",
      runStatus: "running",
      knownLaneIds: ["lane-1", "lane-2"],
    });
    assert.deepEqual(rLive, { delivery: "live", liveCount: 1, queued: false });
    assert.deepEqual(liveSteersByLane.get("lane-1"), ["Focus on loop tiling"]);

    // 1b. Targeted steer on idle lane-2 -> QUEUED, does not hit lane-1
    const rIdle = await registry.steer({
      runId: "run_steer_1",
      laneId: "lane-2",
      data: "Try unroll factor 4",
      actor: "owner:alice",
      runStatus: "running",
      knownLaneIds: ["lane-1", "lane-2"],
    });
    assert.deepEqual(rIdle, { delivery: "queued", liveCount: 0, queued: true });
    assert.deepEqual(liveSteersByLane.get("lane-1"), ["Focus on loop tiling"]);

    // 1c. "All lanes" broadcast while lane-1 is active & lane-2 is idle:
    //     lane-1 receives live, lane-2 gets 1-turn queued, delivery is "live"
    const rAll = await registry.steer({
      runId: "run_steer_1",
      data: "Avoid malloc in hot path",
      actor: "owner:alice",
      runStatus: "running",
      knownLaneIds: ["lane-1", "lane-2"],
    });
    assert.equal(rAll.delivery, "live");
    assert.equal(rAll.liveCount, 1);
    assert.equal(rAll.queued, true);
    assert.deepEqual(liveSteersByLane.get("lane-1"), [
      "Focus on loop tiling",
      "Avoid malloc in hot path",
    ]);

    // Finish lane-1's first attempt
    gateByLane.get("lane-1")?.release();
    gateByLane.delete("lane-1");
    await lane1Promise;

    // 2. Next turn on lane-1 must NOT re-receive the broadcast it already got live!
    await runAttempt("lane-1", "att-2");
    const lane1Turn2 = receivedInstructions.find((r) => r.attemptId === "att-2");
    assert.ok(lane1Turn2);
    assert.equal(
      lane1Turn2.instructions.includes("Avoid malloc in hot path"),
      false,
      "lane-1 already got broadcast live and must not receive it again",
    );

    // 3. Next turn on lane-2 MUST receive both its targeted queued steer AND the broadcast steer!
    await runAttempt("lane-2", "att-3");
    const lane2Turn1 = receivedInstructions.find((r) => r.attemptId === "att-3");
    assert.ok(lane2Turn1);
    assert.match(lane2Turn1.instructions, /Try unroll factor 4/);
    assert.match(lane2Turn1.instructions, /Avoid malloc in hot path/);

    // 4. Subsequent turn on lane-2 must have pending steers cleared (1-turn only)!
    await runAttempt("lane-2", "att-4");
    const lane2Turn2 = receivedInstructions.find((r) => r.attemptId === "att-4");
    assert.ok(lane2Turn2);
    assert.equal(lane2Turn2.instructions.includes("Try unroll factor 4"), false);
    assert.equal(lane2Turn2.instructions.includes("Avoid malloc in hot path"), false);

    // 5. Paused run queues steer for resume and consumes once per lane
    const rPaused = await registry.steer({
      runId: "run_steer_1",
      data: "Resume with AVX2",
      actor: "owner:alice",
      runStatus: "paused",
      knownLaneIds: ["lane-1", "lane-2"],
    });
    assert.deepEqual(rPaused, { delivery: "queued", liveCount: 0, queued: true });
    await runAttempt("lane-1", "att-5");
    await runAttempt("lane-2", "att-6");
    await runAttempt("lane-1", "att-7");
    assert.match(
      receivedInstructions.find((r) => r.attemptId === "att-5")?.instructions ?? "",
      /Resume with AVX2/,
    );
    assert.match(
      receivedInstructions.find((r) => r.attemptId === "att-6")?.instructions ?? "",
      /Resume with AVX2/,
    );
    assert.equal(
      receivedInstructions
        .find((r) => r.attemptId === "att-7")
        ?.instructions.includes("Resume with AVX2"),
      false,
    );

    // 6. Completed / closed runs reject with CONFLICT (409)
    for (const status of ["completed", "closed"] as const) {
      await assert.rejects(
        () =>
          registry.steer({
            runId: "run_steer_1",
            data: "too late",
            actor: "owner:alice",
            runStatus: status,
          }),
        (err) => isThermiteError(err) && err.code === "CONFLICT" && err.status === 409,
      );
    }
  } finally {
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Door HTTP + MCP + PolicyGrant + Agent Wall: terminal.input (delivery, 409, echo) and runs.directives_mutate", async () => {
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const steering = new RunSteeringRegistry();
  const ctl = await createControlServer({
    sql,
    bus,
    port: 0,
    noAuthLoopback: false,
    gitPreflightCache: createMockGitPreflightCache(),
    onTerminalInput: (input) => steering.steer(input),
  });

  try {
    const boot = await postJson(`${ctl.url}/v1/auth/bootstrap`, {
      username: "owner",
      password: "super-strong-password",
    });
    assert.equal(boot.status, 201);
    const ownerCookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { cookie: ownerCookie },
    });

    const viewerTok = await ownerClient.call("tokens.create", {
      label: "viewer-steer",
      principalKind: "operator_token",
      profile: "viewer",
    });
    const opTok = await ownerClient.call("tokens.create", {
      label: "op-steer",
      principalKind: "operator_token",
      profile: "operator",
    });
    const delTok = await ownerClient.call("tokens.create", {
      label: "del-steer",
      principalKind: "delegated_agent",
      profile: "autonomous_delegate",
    });

    const cmp = await ownerClient.call("campaigns.create", {
      name: "steer-cmp",
      yaml: SAMPLE_YAML,
    });
    const run = await ownerClient.call("runs.start", { campaignId: cmp.campaignId });

    // 1. Register an active session on lane-1 and steer it live via terminal.input
    const liveSteers: string[] = [];
    const fakeSession: HarnessSession = {
      sessionId: "sess-live-1",
      runTurn() {
        return (async function* () {})();
      },
      async steer(text) {
        liveSteers.push(text);
        return { id: "st-1", mode: "live" };
      },
      async cancel() {},
      async close() {},
    };
    steering.registerSession({
      runId: run.runId,
      sessionId: fakeSession.sessionId,
      laneId: "lane-1",
      role: "worker",
      session: fakeSession,
    });

    const liveOut = await ownerClient.call("terminal.input", {
      runId: run.runId,
      laneId: "lane-1",
      data: "Use SIMD intrinsics",
    });
    assert.deepEqual(liveOut, { runId: run.runId, accepted: true, delivery: "live" });
    assert.deepEqual(liveSteers, ["Use SIMD intrinsics"]);

    const termLive = bus.liveMessages.find(
      (m) => m.subject === runLiveSubject(run.runId, "terminal"),
    );
    assert.ok(termLive, "Must publish echo on t.run.<runId>.live.terminal");
    const termData = termLive.data as Record<string, unknown>;
    assert.equal(termData.laneId, "lane-1");
    assert.equal(termData.data, "Use SIMD intrinsics");
    assert.equal(termData.delivery, "live");
    assert.ok(typeof termData.actor === "string" && termData.actor.length > 0);

    // 2. Pause run -> terminal.input queues for resume
    await ownerClient.call("runs.pause", { runId: run.runId, reason: "operator_pause" });
    const pausedOut = await ownerClient.call("terminal.input", {
      runId: run.runId,
      data: "Check cache misses after resume",
    });
    assert.deepEqual(pausedOut, { runId: run.runId, accepted: true, delivery: "queued" });

    // 3. runs.directives_mutate parity: REST + MCP + PolicyGrant
    // Viewer denied (403)
    const viewerDir = await postJson(
      `${ctl.url}/v1/runs/${run.runId}/directives`,
      { action: "add", kind: "focus", instruction: "Not allowed" },
      { authorization: `Bearer ${viewerTok.token}` },
    );
    assert.equal(viewerDir.status, 403);

    // Operator allowed via REST
    const opDir = await postJson(
      `${ctl.url}/v1/runs/${run.runId}/directives`,
      { action: "add", kind: "constraint", instruction: "Keep memory under 2GB", laneId: "lane-1" },
      { authorization: `Bearer ${opTok.token}` },
    );
    assert.equal(opDir.status, 200);
    const dirsAfterAdd = opDir.body.directives as Array<{
      id: string;
      kind: string;
      instruction: string;
      laneId?: string;
    }>;
    assert.equal(dirsAfterAdd.length, 1);
    assert.equal(dirsAfterAdd[0]?.kind, "constraint");
    assert.equal(dirsAfterAdd[0]?.laneId, "lane-1");

    // Delegated agent allowed via MCP tools/call
    const mcpDir = await postJson(
      `${ctl.url}/mcp`,
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "runs_directives_mutate",
          arguments: {
            runId: run.runId,
            action: "remove",
            directiveId: dirsAfterAdd[0]?.id,
          },
        },
      },
      { authorization: `Bearer ${delTok.token}` },
    );
    assert.equal(mcpDir.status, 200);
    const mcpResult = mcpDir.body.result as { content?: Array<{ text?: string }> };
    const parsedMcp = JSON.parse(mcpResult.content?.[0]?.text ?? "{}") as { directives: unknown[] };
    assert.equal(parsedMcp.directives.length, 0);

    // 4. Agent Wall: run_worker and run_advisor unconditionally denied (403) on BOTH terminal.input and runs.directives_mutate
    for (const internalRole of ["run_worker", "run_advisor"] as const) {
      const termBlocked = await postJson(
        `${ctl.url}/v1/runs/${run.runId}/terminal`,
        { data: "jailbreak" },
        {
          cookie: ownerCookie,
          "x-thermite-internal-role": internalRole,
        },
      );
      assert.equal(termBlocked.status, 403, `${internalRole} must be denied terminal.input`);

      const dirBlocked = await postJson(
        `${ctl.url}/v1/runs/${run.runId}/directives`,
        { action: "add", kind: "focus", instruction: "jailbreak" },
        {
          cookie: ownerCookie,
          "x-thermite-internal-role": internalRole,
        },
      );
      assert.equal(dirBlocked.status, 403, `${internalRole} must be denied runs.directives_mutate`);
    }

    // 5. Completed run rejects terminal.input with 409 CONFLICT
    await ctl.record.dispatch({
      type: "run.status_changed",
      runId: run.runId,
      status: "completed",
      reason: "done",
      actor: { principalId: "owner:test", principalKind: "owner_session" },
    });
    const completedRes = await postJson(
      `${ctl.url}/v1/runs/${run.runId}/terminal`,
      { data: "steer after complete" },
      { cookie: ownerCookie },
    );
    assert.equal(completedRes.status, 409);
    assert.equal((completedRes.body.error as { code?: string })?.code, "CONFLICT");

    // 6. Closed run also rejects terminal.input with 409 CONFLICT
    const run2 = await ownerClient.call("runs.start", { campaignId: cmp.campaignId });
    await ownerClient.call("runs.close", { runId: run2.runId, reason: "finished" });
    const closedRes = await postJson(
      `${ctl.url}/v1/runs/${run2.runId}/terminal`,
      { data: "steer after close" },
      { cookie: ownerCookie },
    );
    assert.equal(closedRes.status, 409);
    assert.equal((closedRes.body.error as { code?: string })?.code, "CONFLICT");
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("RunLiveBuffer: per-session delta coalescing, turn/byte bounds, clear/LRU eviction, and zero-gap SSE snapshot", async () => {
  // 1. Unit tests for RunLiveBuffer coalescing & bounds
  const buf = new RunLiveBuffer();
  assert.equal(DEFAULT_LIVE_BUFFER_MAX_TURNS, 25);
  assert.equal(DEFAULT_LIVE_BUFFER_MAX_BYTES, 256 * 1024);

  const subj = runLiveSubject("run_buf_1", "harness");
  // Interleaved deltas across 2 concurrent sessions coalesce per sessionId!
  buf.append("run_buf_1", {
    subject: subj,
    data: {
      type: "text_delta",
      delta: "Hello ",
      sessionId: "s1",
      role: "worker",
      laneId: "lane-1",
    },
    at: 1000,
  });
  buf.append("run_buf_1", {
    subject: subj,
    data: {
      type: "text_delta",
      delta: "Alpha ",
      sessionId: "s2",
      role: "worker",
      laneId: "lane-2",
    },
    at: 1001,
  });
  buf.append("run_buf_1", {
    subject: subj,
    data: {
      type: "text_delta",
      delta: "world!",
      sessionId: "s1",
      role: "worker",
      laneId: "lane-1",
    },
    at: 1002,
  });
  buf.append("run_buf_1", {
    subject: subj,
    data: { type: "text_delta", delta: "beta!", sessionId: "s2", role: "worker", laneId: "lane-2" },
    at: 1003,
  });
  // Tool call on s1 breaks delta coalescing for s1 only
  buf.append("run_buf_1", {
    subject: subj,
    data: {
      type: "tool_start",
      callId: "c1",
      name: "read_file",
      sessionId: "s1",
      role: "worker",
      laneId: "lane-1",
    },
    at: 1004,
  });
  buf.append("run_buf_1", {
    subject: subj,
    data: {
      type: "text_delta",
      delta: "After tool",
      sessionId: "s1",
      role: "worker",
      laneId: "lane-1",
    },
    at: 1005,
  });

  const snap1 = buf.getSnapshot("run_buf_1");
  assert.equal(
    snap1.entries.length,
    4,
    "Interleaved deltas should coalesce per sessionId without crossing tools",
  );
  assert.equal((snap1.entries[0]?.data as { delta?: string } | undefined)?.delta, "Hello world!");
  assert.equal((snap1.entries[1]?.data as { delta?: string } | undefined)?.delta, "Alpha beta!");
  assert.equal((snap1.entries[2]?.data as { type?: string } | undefined)?.type, "tool_start");
  assert.equal((snap1.entries[3]?.data as { delta?: string } | undefined)?.delta, "After tool");
  assert.equal(snap1.truncated, false);

  // Turn bound eviction (25 turns default)
  for (let i = 0; i < 30; i += 1) {
    const sid = `turn-s-${i}`;
    buf.append("run_turns", {
      subject: runLiveSubject("run_turns", "harness"),
      data: {
        type: "text_delta",
        delta: `turn-${i}`,
        sessionId: sid,
        role: "worker",
        laneId: "lane-1",
      },
      at: 2000 + i,
    });
    buf.append("run_turns", {
      subject: runLiveSubject("run_turns", "harness"),
      data: {
        type: "turn_end",
        stopReason: "end_turn",
        sessionId: sid,
        role: "worker",
        laneId: "lane-1",
      },
      at: 2000 + i,
    });
  }
  const snapTurns = buf.getSnapshot("run_turns");
  assert.equal(snapTurns.truncated, true);
  const turnEndCount = snapTurns.entries.filter(
    (e) => (e.data as { type?: string }).type === "turn_end",
  ).length;
  assert.equal(turnEndCount, DEFAULT_LIVE_BUFFER_MAX_TURNS);
  assert.equal(
    snapTurns.entries.some((e) => (e.data as { sessionId?: string }).sessionId === "turn-s-0"),
    false,
    "Oldest turns beyond 25 must be evicted",
  );
  assert.ok(
    snapTurns.entries.some((e) => (e.data as { sessionId?: string }).sessionId === "turn-s-29"),
    "Newest turns must be retained",
  );

  // Byte bound eviction
  const tinyBuf = new RunLiveBuffer({ maxTurnsPerRun: 25, maxBytesPerRun: 1024 });
  for (let i = 0; i < 20; i += 1) {
    tinyBuf.append("run_bytes", {
      subject: runLiveSubject("run_bytes", "harness"),
      data: {
        type: "text_delta",
        delta: `${i}:${"x".repeat(200)}`,
        sessionId: `bs-${i}`,
        role: "worker",
      },
      at: 3000 + i,
    });
  }
  const snapBytes = tinyBuf.getSnapshot("run_bytes");
  assert.equal(snapBytes.truncated, true);
  assert.ok(snapBytes.bytes <= 1024, `Expected bytes (${snapBytes.bytes}) <= 1024`);

  // Clear evicts cleanly
  buf.clear("run_buf_1");
  assert.equal(buf.getSnapshot("run_buf_1").entries.length, 0);

  // 2. End-to-end SSE test: event: connected -> event: snapshot -> deduplicated event: live
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const liveBuffer = new RunLiveBuffer();
  const ctl = await createControlServer({
    sql,
    bus,
    liveBuffer,
    port: 0,
    noAuthLoopback: true,
  });

  try {
    const runId = "run_sse_snap";
    const hSubj = runLiveSubject(runId, "harness");
    const cSubj = runLiveSubject(runId, "control");

    const seq1 = liveBuffer.recordSubject(
      cSubj,
      { type: "control.started", mode: "hill_climb" },
      10_000,
    );
    const seq2 = liveBuffer.recordSubject(
      hSubj,
      {
        type: "text_delta",
        delta: "Part 1 ",
        sessionId: "s-sse",
        role: "worker",
        laneId: "lane-1",
      },
      10_001,
    );
    const seq3 = liveBuffer.recordSubject(
      hSubj,
      { type: "text_delta", delta: "Part 2", sessionId: "s-sse", role: "worker", laneId: "lane-1" },
      10_002,
    );
    assert.ok(seq1 && seq2 && seq3 && seq3 > seq2);

    const ac = new AbortController();
    const res = await fetch(`${ctl.url}/v1/runs/${runId}/live`, { signal: ac.signal });
    assert.equal(res.status, 200);
    const reader = res.body?.getReader();
    assert.ok(reader);
    const dec = new TextDecoder();
    let raw = "";
    const readUntil = async (needle: string) => {
      while (!raw.includes(needle)) {
        const chunk = await reader.read();
        if (chunk.done) break;
        raw += dec.decode(chunk.value, { stream: true });
      }
    };

    await readUntil("event: snapshot\n");
    // Simulate a duplicate race delivery (liveSeq <= snapshot.lastSeq) AND a genuinely new live event
    await bus.publishLive(hSubj, {
      type: "text_delta",
      delta: "DUPLICATE_SHOULD_DROP",
      sessionId: "s-sse",
      liveSeq: seq3,
    });
    const seq4 = liveBuffer.recordSubject(
      hSubj,
      {
        type: "turn_end",
        stopReason: "end_turn",
        sessionId: "s-sse",
        role: "worker",
        laneId: "lane-1",
      },
      10_005,
    );
    await bus.publishLive(hSubj, {
      type: "turn_end",
      stopReason: "end_turn",
      sessionId: "s-sse",
      role: "worker",
      laneId: "lane-1",
      liveSeq: seq4,
    });

    await readUntil('"stopReason":"end_turn"');
    ac.abort();
    await reader.cancel().catch(() => undefined);

    // Parse SSE frames in order
    const frames = raw
      .split("\n\n")
      .map((block) => block.trim())
      .filter(Boolean)
      .map((block) => {
        const evLine = block.split("\n").find((l) => l.startsWith("event:"));
        const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
        return {
          event: evLine?.slice(6).trim(),
          data: dataLine ? (JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>) : null,
        };
      });

    assert.equal(frames[0]?.event, "connected");
    assert.equal(frames[1]?.event, "snapshot");
    const snapFrame = frames[1]?.data as unknown as RunLiveSnapshot;
    assert.equal(snapFrame.runId, runId);
    assert.equal(snapFrame.lastSeq, seq3);
    assert.equal(
      snapFrame.entries.length,
      2,
      "Snapshot should contain control.started + coalesced text_delta",
    );
    assert.equal(
      (snapFrame.entries[1]?.data as { delta?: string } | undefined)?.delta,
      "Part 1 Part 2",
    );

    const liveFrames = frames.filter((f) => f.event === "live");
    assert.equal(
      liveFrames.some((f) => JSON.stringify(f.data).includes("DUPLICATE_SHOULD_DROP")),
      false,
      "Events already covered by snapshot.lastSeq must be deduplicated",
    );
    assert.equal(liveFrames.length, 1);
    assert.equal((liveFrames[0]?.data as { data?: { type?: string } })?.data?.type, "turn_end");
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("RunLiveBuffer: does not coalesce deltas across sessionId: null milestones and keeps snapshot timestamps monotonic", () => {
  const buf = new RunLiveBuffer();
  const hSubj = runLiveSubject("run_mono", "harness");
  const delta = (sessionId: string, laneId: string, text: string, at: number) =>
    buf.append("run_mono", {
      subject: hSubj,
      data: { type: "text_delta", delta: text, sessionId, role: "worker", laneId },
      at,
    });

  delta("s1", "lane-1", "Before ", 1000);
  delta("s2", "lane-2", "Peer A ", 1001);
  delta("s1", "lane-1", "need.", 1002);
  delta("s2", "lane-2", "Peer B", 1003);
  buf.append("run_mono", {
    subject: runLiveSubject("run_mono", "need"),
    data: { type: "need.resolved", runId: "run_mono", needId: "n1", resolution: "dismiss" },
    at: 1005,
  });
  delta("s1", "lane-1", "After ", 1010);
  delta("s1", "lane-1", "need!", 1012);

  const snap = buf.getSnapshot("run_mono");
  assert.equal(
    snap.entries.length,
    4,
    "Post-milestone deltas must not coalesce across null barrier",
  );
  assert.deepEqual(
    snap.entries.map((e) => [
      e.at,
      (e.data as { delta?: string; type?: string }).delta ?? (e.data as { type?: string }).type,
    ]),
    [
      [1000, "Before need."],
      [1001, "Peer A Peer B"],
      [1005, "need.resolved"],
      [1010, "After need!"],
    ],
  );
  for (let i = 1; i < snap.entries.length; i += 1) {
    assert.ok((snap.entries[i - 1]?.at ?? 0) <= (snap.entries[i]?.at ?? 0));
    assert.ok(
      (snap.entries[i - 1]?.seq ?? 0) < (snap.entries[i]?.seq ?? 0),
      "Snapshot entry seq must stay strictly monotonic without in-place seq mutation (MED-03)",
    );
  }
});

test("RunLiveBuffer: evicts non-turn .job stderr floods first (64 KiB cap), preserves real agent turns intact, and keeps coalesced seq strictly monotonic", () => {
  assert.equal(DEFAULT_LIVE_BUFFER_MAX_NON_TURN_BYTES, 64 * 1024);

  const buf = new RunLiveBuffer();
  const hSubj = runLiveSubject("run_flood", "harness");
  const jSubj = runLiveSubject("run_flood", "job");

  // 1. Seed 2 real agent turns (interleaved deltas to also verify MED-03 seq monotonicity)
  const s1Seq1 = buf.recordSubject(
    hSubj,
    {
      type: "text_delta",
      delta: "Analyzing kernel ",
      sessionId: "sess-a",
      role: "worker",
      laneId: "lane-1",
    },
    1000,
  );
  const s2Seq1 = buf.recordSubject(
    hSubj,
    {
      type: "text_delta",
      delta: "Reviewing ",
      sessionId: "sess-b",
      role: "advisor",
      laneId: "advisor",
    },
    1001,
  );
  const s1Seq2 = buf.recordSubject(
    hSubj,
    {
      type: "text_delta",
      delta: "hot loop.",
      sessionId: "sess-a",
      role: "worker",
      laneId: "lane-1",
    },
    1002,
  );
  const s2Seq2 = buf.recordSubject(
    hSubj,
    {
      type: "text_delta",
      delta: "cache tiling.",
      sessionId: "sess-b",
      role: "advisor",
      laneId: "advisor",
    },
    1003,
  );
  assert.ok(s1Seq1 && s2Seq1 && s1Seq2 && s2Seq2);
  assert.ok(s1Seq2 > s2Seq1 && s2Seq2 > s1Seq2, "recordSubject must return advancing lastSeq");

  buf.recordSubject(
    hSubj,
    {
      type: "tool_start",
      callId: "call-1",
      name: "edit_file",
      sessionId: "sess-a",
      role: "worker",
      laneId: "lane-1",
    },
    1004,
  );
  buf.recordSubject(
    hSubj,
    {
      type: "turn_end",
      stopReason: "end_turn",
      sessionId: "sess-a",
      role: "worker",
      laneId: "lane-1",
    },
    1005,
  );
  buf.recordSubject(
    hSubj,
    {
      type: "turn_end",
      stopReason: "end_turn",
      sessionId: "sess-b",
      role: "advisor",
      laneId: "advisor",
    },
    1006,
  );

  // Verify coalesced entries retained original monotonic seqs without in-place mutation
  const preFlood = buf.getSnapshot("run_flood");
  assert.equal(preFlood.entries[0]?.seq, s1Seq1);
  assert.equal(preFlood.entries[1]?.seq, s2Seq1);
  for (let i = 1; i < preFlood.entries.length; i += 1) {
    assert.ok((preFlood.entries[i - 1]?.seq ?? 0) < (preFlood.entries[i]?.seq ?? 0));
  }

  // 2. Flood > 256 KiB (~320 KiB) of turnGroup === null .job stderr chunks
  const chunkPayload = "stderr-line ".repeat(90); // ~1 KiB per chunk
  for (let i = 0; i < 320; i += 1) {
    buf.recordSubject(
      jSubj,
      {
        jobId: "job:run_flood:1",
        machineId: "m-1",
        stream: "stderr",
        data: `[${i}] ${chunkPayload}\n`,
      },
      2000 + i,
    );
  }

  const snap = buf.getSnapshot("run_flood");
  assert.equal(snap.truncated, true);
  assert.ok(
    snap.bytes <= DEFAULT_LIVE_BUFFER_MAX_BYTES,
    `Total bytes (${snap.bytes}) must remain <= ${DEFAULT_LIVE_BUFFER_MAX_BYTES}`,
  );

  const harnessEntries = snap.entries.filter((e) => e.subject === hSubj);
  const jobEntries = snap.entries.filter((e) => e.subject === jSubj);
  assert.equal(
    harnessEntries.length,
    5,
    "All real agent turn entries must survive > 256 KiB .job stderr flood intact",
  );
  assert.equal(
    (harnessEntries[0]?.data as { delta?: string } | undefined)?.delta,
    "Analyzing kernel hot loop.",
  );
  assert.equal(
    (harnessEntries[1]?.data as { delta?: string } | undefined)?.delta,
    "Reviewing cache tiling.",
  );
  const jobBytes = jobEntries.reduce(
    (acc, e) => acc + Buffer.byteLength(JSON.stringify(e), "utf8"),
    0,
  );
  assert.ok(
    jobBytes <= DEFAULT_LIVE_BUFFER_MAX_NON_TURN_BYTES,
    `Non-turn .job bytes (${jobBytes}) must respect ${DEFAULT_LIVE_BUFFER_MAX_NON_TURN_BYTES} cap`,
  );
  assert.ok(
    jobEntries.some((e) =>
      String((e.data as { data?: string } | undefined)?.data ?? "").includes("[319]"),
    ),
    "Newest .job stderr tail should still be retained",
  );
  for (let i = 1; i < snap.entries.length; i += 1) {
    assert.ok((snap.entries[i - 1]?.seq ?? 0) < (snap.entries[i]?.seq ?? 0));
  }

  // 3. Even when real agent turns consume ~210 KiB (< 256 KiB), adding 100 KiB of .job stderr
  //    must evict .job entries FIRST under maxBytesPerRun without evicting any real agent turn.
  const heavyBuf = new RunLiveBuffer();
  const hSubj2 = runLiveSubject("run_heavy", "harness");
  const jSubj2 = runLiveSubject("run_heavy", "job");
  for (let t = 0; t < 4; t += 1) {
    const sid = `heavy-turn-${t}`;
    heavyBuf.recordSubject(
      hSubj2,
      {
        type: "text_delta",
        delta: `T${t}:${"A".repeat(50 * 1024)}`,
        sessionId: sid,
        role: "worker",
      },
      3000 + t * 2,
    );
    heavyBuf.recordSubject(
      hSubj2,
      { type: "turn_end", stopReason: "end_turn", sessionId: sid, role: "worker" },
      3001 + t * 2,
    );
  }
  for (let i = 0; i < 100; i += 1) {
    heavyBuf.recordSubject(
      jSubj2,
      { jobId: "job:run_heavy:1", stream: "stderr", data: `burst-${i}:${"z".repeat(1024)}` },
      4000 + i,
    );
  }
  const heavySnap = heavyBuf.getSnapshot("run_heavy");
  assert.ok(heavySnap.bytes <= DEFAULT_LIVE_BUFFER_MAX_BYTES);
  const keptTurns = heavySnap.entries.filter(
    (e) => e.subject === hSubj2 && (e.data as { type?: string }).type === "turn_end",
  );
  assert.equal(
    keptTurns.length,
    4,
    "All 4 real agent turns (~200 KiB) must be preserved by evicting non-turn .job logs first",
  );
});

test("bootControlRuntime: libfx onLiveEvent returns emitRawLive promise so final turn_end flushes before turn closes", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "thermite-live-flush-"));
  const sql = await createTestPgSql();
  const rawBus = createTestBus();

  let turnEndFlushed = false;
  let turnEndFlushedBeforeComplete: boolean | null = null;
  let completedSeen = false;

  const bus: typeof rawBus = {
    ...rawBus,
    async publishLive(subject, payload) {
      const obj =
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : null;
      if (subject.endsWith(".live.harness") && obj?.type === "turn_end") {
        // Delay turn_end publish to verify harness-libfx awaits onLiveEvent's returned promise
        await new Promise((r) => setTimeout(r, 50));
        turnEndFlushed = true;
      }
      if (subject.endsWith(".live.control") && obj?.type === "control.completed") {
        completedSeen = true;
        turnEndFlushedBeforeComplete = turnEndFlushed;
      }
      return rawBus.publishLive(subject, payload);
    },
  };

  const rt = await bootControlRuntime({
    dataDir,
    sql,
    bus,
    port: 0,
    noAuthLoopback: true,
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/models")) {
        return Response.json({ data: [{ id: "test-model" }] });
      }
      const bodyStr =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : "";
      if (bodyStr.includes("submit_advisor_output")) {
        return makeChatSse([
          {
            content: JSON.stringify({
              finding: {
                kind: "clean",
                summary: "Verified research question",
              },
              answerGrade: "solid",
            }),
          },
        ]);
      }
      return makeChatSse([{ content: "completed research synthesis" }]);
    },
  });

  try {
    const client = createThermiteClient({ baseUrl: rt.url });
    const providerStore = rt.server.providerStore;
    assert.ok(providerStore);
    const prov = await providerStore.connectProvider({
      id: "prv_live_flush",
      kind: "ollama",
      name: "Test Ollama",
      authKind: "local_http",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1:11434/v1",
      config: { defaultModel: "test-model", modelIds: ["test-model"] },
      enabled: true,
    });
    await providerStore.setWorkspaceDefaultProviderId(prov.id);

    const cmp = await client.call("campaigns.create", {
      name: "live-flush-research",
      yaml: [
        "name: live-flush-research",
        "mode: research",
        "topic: Flush test",
        "max_rounds: 1",
        "questions:",
        "  - Does turn_end flush before stream close?",
      ].join("\n"),
    });
    const started = await client.call("runs.start", { campaignId: cmp.campaignId });

    const end = Date.now() + 10_000;
    while (!completedSeen && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(completedSeen, true, "Research run must complete");
    assert.equal(
      turnEndFlushedBeforeComplete,
      true,
      "runtime.ts onLiveEvent must return the emitRawLive promise so harness-libfx awaits turn_end before ending the turn",
    );
    await rt.server.logIngestWriter?.flush();
    const traceLogs = await client.call("logs.query", {
      runId: started.runId,
      sources: ["agent_trace"],
      limit: 50,
    });
    assert.ok(
      traceLogs.entries.some((e) => e.message.includes("[reviewer")),
      `expected reviewer agent_trace entries, got: ${traceLogs.entries.map((e) => e.message).join(" | ")}`,
    );
    assert.equal(
      traceLogs.entries.some((e) => e.message.includes("[advisor")),
      false,
      "reviewer agent_trace entries must not be prefixed with legacy [advisor]",
    );
  } finally {
    await rt.close();
    await sql.end();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("RunSteeringRegistry never steers specialist agent roles (teacher/reviewer/auditor/combiner/bootstrap) on broadcast or direct target", async () => {
  const registry = new RunSteeringRegistry();
  const steered: string[] = [];
  const makeSession = (sessionId: string): HarnessSession => ({
    sessionId,
    async *runTurn() {},
    async steer(text) {
      steered.push(`${sessionId}:${text}`);
      return { id: `st-${sessionId}`, mode: "live" as const };
    },
    async cancel() {},
    async close() {},
  });

  registry.registerSession({
    runId: "r-roles",
    sessionId: "s-worker-1",
    laneId: "lane-1",
    role: "worker",
    session: makeSession("s-worker-1"),
  });
  for (const specialist of [
    "teacher",
    "reviewer",
    "auditor",
    "combiner",
    "bootstrap",
    "advisor",
  ] as const) {
    registry.registerSession({
      runId: "r-roles",
      sessionId: `s-${specialist}`,
      laneId: specialist,
      role: specialist as HarnessSessionSpec["role"],
      session: makeSession(`s-${specialist}`),
    });
  }

  // Broadcast to "All lanes" must only reach the worker lane, never specialist roles.
  const broadcast = await registry.steer({
    runId: "r-roles",
    data: "Try vectorization",
    actor: "owner",
    runStatus: "running",
  });
  assert.equal(broadcast.delivery, "live");
  assert.equal(broadcast.liveCount, 1);
  assert.equal(broadcast.queued, false);
  assert.deepEqual(steered, ["s-worker-1:Try vectorization"]);

  // Direct steers addressed to specialist role lanes must never steer them or enqueue worker steers.
  for (const specialist of ["teacher", "reviewer", "auditor", "combiner", "bootstrap", "advisor"]) {
    const res = await registry.steer({
      runId: "r-roles",
      laneId: specialist,
      data: `Do not steer ${specialist}`,
      actor: "owner",
      runStatus: "running",
    });
    assert.equal(res.liveCount, 0, `${specialist} must never receive live steers`);
    assert.equal(res.queued, false, `${specialist} must not enqueue dead worker steers`);
  }
  assert.deepEqual(steered, ["s-worker-1:Try vectorization"]);
  assert.equal(registry.peekPendingSteers("r-roles").length, 0);
});

test("REQ-127: RunLiveBuffer lane-fair turn eviction protects sole specialist turns across worker churn and byte pressure", () => {
  const buf = new RunLiveBuffer();
  const runId = "run_fair_1";
  const subj = runLiveSubject(runId, "harness");

  // 1. Seed 1 turn each for teacher, reviewer, and auditor
  let ts = 1_000;
  for (const role of ["teacher", "reviewer", "auditor"] as const) {
    ts += 10;
    buf.append(runId, {
      subject: subj,
      at: ts,
      data: {
        type: "text_delta",
        delta: `${role}-initial-analysis`,
        sessionId: `s-${role}-1`,
        role,
        laneId: role,
      },
    });
    ts += 10;
    buf.append(runId, {
      subject: subj,
      at: ts,
      data: {
        type: "turn_end",
        stopReason: "end_turn",
        sessionId: `s-${role}-1`,
        role,
        laneId: role,
      },
    });
  }

  // 2. Flood 30 turns on lane-1 (exceeding DEFAULT_LIVE_BUFFER_MAX_TURNS = 25)
  for (let i = 1; i <= 30; i += 1) {
    ts += 10;
    buf.append(runId, {
      subject: subj,
      at: ts,
      data: {
        type: "text_delta",
        delta: `lane1-turn-${i}`,
        sessionId: `s-l1-${i}`,
        role: "worker",
        laneId: "lane-1",
      },
    });
    ts += 10;
    buf.append(runId, {
      subject: subj,
      at: ts,
      data: {
        type: "turn_end",
        stopReason: "end_turn",
        sessionId: `s-l1-${i}`,
        role: "worker",
        laneId: "lane-1",
      },
    });
  }

  const snap = buf.getSnapshot(runId);
  assert.equal(snap.truncated, true);
  assert.ok(snap.bytes <= DEFAULT_LIVE_BUFFER_MAX_BYTES);
  const sessions = new Set(
    snap.entries
      .map((e) => (e.data as Record<string, unknown>).sessionId)
      .filter((x): x is string => typeof x === "string"),
  );
  assert.equal(sessions.size, DEFAULT_LIVE_BUFFER_MAX_TURNS, "strictly preserves 25-turn ceiling");
  assert.ok(sessions.has("s-teacher-1"), "teacher sole turn must survive 30 lane-1 turns");
  assert.ok(sessions.has("s-reviewer-1"), "reviewer sole turn must survive 30 lane-1 turns");
  assert.ok(sessions.has("s-auditor-1"), "auditor sole turn must survive 30 lane-1 turns");
  assert.equal(sessions.has("s-l1-1"), false, "oldest lane-1 turns must be evicted first");
  assert.ok(sessions.has("s-l1-30"), "newest lane-1 turn must remain");

  // 3. Byte-pressure eviction also evicts older multi-turn worker turns before sole teacher turn
  const byteBuf = new RunLiveBuffer({ maxTurnsPerRun: 25, maxBytesPerRun: 2_048 });
  const r2 = "run_fair_bytes";
  const subj2 = runLiveSubject(r2, "harness");
  byteBuf.append(r2, {
    subject: subj2,
    at: 100,
    data: {
      type: "text_delta",
      delta: "keep-teacher",
      sessionId: "st-sole",
      role: "teacher",
      laneId: "teacher",
    },
  });
  byteBuf.append(r2, {
    subject: subj2,
    at: 110,
    data: {
      type: "turn_end",
      stopReason: "end_turn",
      sessionId: "st-sole",
      role: "teacher",
      laneId: "teacher",
    },
  });
  for (let i = 1; i <= 5; i += 1) {
    byteBuf.append(r2, {
      subject: subj2,
      at: 200 + i * 10,
      data: {
        type: "text_delta",
        delta: `w${i}:${"x".repeat(450)}`,
        sessionId: `sw-${i}`,
        role: "worker",
        laneId: "lane-1",
      },
    });
    byteBuf.append(r2, {
      subject: subj2,
      at: 205 + i * 10,
      data: {
        type: "turn_end",
        stopReason: "end_turn",
        sessionId: `sw-${i}`,
        role: "worker",
        laneId: "lane-1",
      },
    });
  }
  const snap2 = byteBuf.getSnapshot(r2);
  assert.ok(snap2.bytes <= 2_048, `byte ceiling violated: ${snap2.bytes}`);
  const s2Set = new Set(snap2.entries.map((e) => (e.data as Record<string, unknown>).sessionId));
  assert.ok(
    s2Set.has("st-sole"),
    "teacher sole turn must survive byte-pressure eviction of multi-turn lane-1",
  );
  assert.ok(s2Set.has("sw-5"), "newest worker turn survives");
  assert.equal(s2Set.has("sw-1"), false, "oldest worker turn evicted under byte pressure");

  // 4. Fallback to strict FIFO when every lane has <= 1 turn (26 distinct lanes)
  const fifoBuf = new RunLiveBuffer({ maxTurnsPerRun: 4 });
  const r3 = "run_fair_fifo";
  const subj3 = runLiveSubject(r3, "harness");
  for (let i = 1; i <= 6; i += 1) {
    fifoBuf.append(r3, {
      subject: subj3,
      at: i * 10,
      data: {
        type: "text_delta",
        delta: `d${i}`,
        sessionId: `uniq-${i}`,
        role: "worker",
        laneId: `lane-${i}`,
      },
    });
    fifoBuf.append(r3, {
      subject: subj3,
      at: i * 10 + 1,
      data: {
        type: "turn_end",
        stopReason: "end_turn",
        sessionId: `uniq-${i}`,
        role: "worker",
        laneId: `lane-${i}`,
      },
    });
  }
  const s3Set = new Set(
    fifoBuf.getSnapshot(r3).entries.map((e) => (e.data as Record<string, unknown>).sessionId),
  );
  assert.equal(s3Set.size, 4);
  assert.equal(s3Set.has("uniq-1"), false);
  assert.equal(s3Set.has("uniq-2"), false);
  assert.ok(s3Set.has("uniq-3") && s3Set.has("uniq-6"));
});

test("REQ-127: recordHarnessTraceEvent persists structured meta (evType, callId, toolName, durationMs, isError, model_usage debug) with human-readable body", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "thermite-trace-meta-"));
  const sql = await createTestPgSql();
  const bus = createTestBus();

  let advisorSeen = false;
  const scriptedHarness: HarnessPlugin = {
    id: "scripted-trace",
    name: "scripted-trace",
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
        async *runTurn() {
          if (spec.role === "reviewer") {
            advisorSeen = true;
            yield { type: "reasoning_delta", delta: "Checking evidence." };
            yield {
              type: "tool_start",
              callId: "tc-1",
              name: "read_file",
              inputPreview: '{"path":"notes.md"}',
            };
            await new Promise((r) => setTimeout(r, 30));
            yield {
              type: "tool_end",
              callId: "tc-1",
              name: "read_file",
              isError: false,
              outputPreview: "ok contents",
            };
            yield {
              type: "tool_start",
              callId: "tc-2",
              name: "read_attempt_logs",
              inputPreview: '{"attemptId":"missing"}',
            };
            await new Promise((r) => setTimeout(r, 15));
            yield {
              type: "tool_end",
              callId: "tc-2",
              name: "read_attempt_logs",
              isError: true,
              outputPreview: "not found",
            };
            yield {
              type: "model_usage",
              usage: {
                at: new Date().toISOString(),
                calls: 1,
                tokensIn: 3200,
                cachedIn: 1100,
                cacheWriteIn: 200,
                tokensOut: 180,
                reasoning: 40,
                firstTokenMs: 50,
                callMs: 300,
                serverCompletionMs: 250,
                purpose: "agent",
                modelId: "test-model",
                effort: "medium",
                costUsd: 0.012,
              },
            };
            yield { type: "compacted", tokensBefore: 5000, tokensAfter: 2000, summary: "trimmed" };
            yield {
              type: "provider_wait",
              reason: "rate_limit",
              untilIso: "2026-12-22T03:00:00Z",
            };
            yield {
              type: "text_delta",
              delta: JSON.stringify({
                finding: { kind: "clean", summary: "Verified trace metadata" },
                answerGrade: "solid",
              }),
            };
            yield { type: "turn_end", stopReason: "end_turn" };
            return;
          }
          yield { type: "text_delta", delta: "synthesized report" };
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        async steer() {
          return { id: "s1", mode: "queued" };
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
    harness: scriptedHarness,
  });

  try {
    const client = createThermiteClient({ baseUrl: rt.url });
    const providerStore = rt.server.providerStore;
    assert.ok(providerStore);
    const prov = await providerStore.connectProvider({
      id: "prv_trace_meta",
      kind: "ollama",
      name: "Trace Ollama",
      authKind: "local_http",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1:11434/v1",
      config: { defaultModel: "test-model", modelIds: ["test-model"] },
      enabled: true,
    });
    await providerStore.setWorkspaceDefaultProviderId(prov.id);

    const cmp = await client.call("campaigns.create", {
      name: "trace-meta-research",
      yaml: [
        "name: trace-meta-research",
        "mode: research",
        "topic: Trace metadata test",
        "max_rounds: 1",
        "questions:",
        "  - Does agent_trace persist structured meta?",
      ].join("\n"),
    });
    const started = await client.call("runs.start", { campaignId: cmp.campaignId });

    const deadline = Date.now() + 10_000;
    while (!advisorSeen && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(advisorSeen, true, "reviewer turn must execute");
    // Wait briefly for turn_end + flush
    await new Promise((r) => setTimeout(r, 100));
    await rt.server.logIngestWriter?.flush();

    const traceLogs = await client.call("logs.query", {
      runId: started.runId,
      sources: ["agent_trace"],
      laneId: "reviewer",
      order: "asc",
      limit: 100,
    });
    const entries = traceLogs.entries;

    const reasoning = entries.find((e) => e.meta?.evType === "reasoning");
    assert.ok(reasoning?.message.includes("[reviewer:reasoning] Checking evidence."));

    const toolStart = entries.find(
      (e) => e.meta?.evType === "tool_start" && e.meta?.callId === "tc-1",
    );
    assert.ok(toolStart);
    assert.equal(toolStart.meta?.toolName, "read_file");
    assert.ok(toolStart.message.includes('[reviewer] tool_start read_file {"path":"notes.md"}'));

    const toolEndOk = entries.find(
      (e) => e.meta?.evType === "tool_end" && e.meta?.callId === "tc-1",
    );
    assert.ok(toolEndOk);
    assert.equal(toolEndOk.meta?.toolName, "read_file");
    assert.equal(toolEndOk.meta?.isError, false);
    assert.ok(
      typeof toolEndOk.meta?.durationMs === "number" && toolEndOk.meta.durationMs >= 15,
      `expected numeric durationMs >= 15, got ${String(toolEndOk.meta?.durationMs)}`,
    );
    assert.ok(toolEndOk.message.includes("[reviewer] tool_end read_file ok contents"));

    const toolEndErr = entries.find(
      (e) => e.meta?.evType === "tool_end" && e.meta?.callId === "tc-2",
    );
    assert.ok(toolEndErr);
    assert.equal(toolEndErr.level, "error");
    assert.equal(toolEndErr.meta?.isError, true);
    assert.ok(
      typeof toolEndErr.meta?.durationMs === "number" && toolEndErr.meta.durationMs >= 5,
      `expected numeric durationMs >= 5, got ${String(toolEndErr.meta?.durationMs)}`,
    );
    assert.ok(toolEndErr.message.includes("[reviewer] tool_end read_attempt_logs (error)"));

    const usageRow = entries.find((e) => e.meta?.evType === "model_usage");
    assert.ok(usageRow, "model_usage trace row must be persisted");
    assert.equal(usageRow.level, "debug", "model_usage trace row must be level debug");
    assert.equal(usageRow.meta?.tokensIn, 3200);
    assert.equal(usageRow.meta?.tokensOut, 180);
    assert.equal(usageRow.meta?.cacheReadTokens, 1100);
    assert.equal(usageRow.meta?.cacheWriteTokens, 200);
    assert.equal(usageRow.meta?.modelId, "test-model");
    assert.equal(usageRow.meta?.costUsd, 0.012);
    assert.equal(usageRow.meta?.serverCompletionMs, 250);
    assert.ok(usageRow.message.includes("[reviewer] model_usage 3200 in / 180 out (test-model)"));

    const compactRow = entries.find((e) => e.meta?.evType === "compacted");
    assert.ok(compactRow?.message.includes("[reviewer] compacted 5000->2000 tok"));

    const waitRow = entries.find((e) => e.meta?.evType === "provider_wait");
    assert.ok(waitRow && waitRow.meta?.untilIso === "2026-12-22T03:00:00Z");

    const textRow = entries.find((e) => e.meta?.evType === "text");
    assert.ok(textRow?.message.includes("[reviewer:text]"));

    const endRow = entries.find((e) => e.meta?.evType === "turn_end");
    assert.ok(endRow);
    assert.equal(endRow.meta?.stopReason, "end_turn");
    assert.ok(endRow.message.includes("[reviewer] turn_end stop=end_turn"));
  } finally {
    await rt.close();
    await sql.end();
    await rm(dataDir, { recursive: true, force: true });
  }
});
