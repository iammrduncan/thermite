import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { runLiveSubject } from "@thermite/core/bus";
import type {
  HarnessEvent,
  HarnessPlugin,
  HarnessSessionSpec,
  HarnessTool,
  PluginSql,
} from "@thermite/core/plugin";
import { FxFencedError, type FxFetch } from "libfx";
import {
  capToolOutput,
  createAnthropicMessagesFetch,
  createLibfxHarnessPlugin,
  createPgHarnessPersistence,
  createRetryFetch,
  createSseUsageFetch,
  createStallGuardFetch,
  extractUsageObject,
  feedSseLines,
  HARNESS_PERSISTENCE_DDL,
  HOST_TOOL_CAP_BYTES,
  LIBFX_PIN,
  type LibfxHarnessOptions,
  parseRetryAfterMs,
} from "../src/index.ts";

type Row = Record<string, unknown>;

function compileSql(strings: TemplateStringsArray, values: readonly unknown[]) {
  let text = strings[0] ?? "";
  for (let i = 0; i < values.length; i++) text += `$${i + 1}${strings[i + 1] ?? ""}`;
  return { text, params: [...values] };
}

function wrapTx(tx: Transaction): PluginSql {
  const exec = async <T extends Row = Row>(
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<T[]> => {
    const { text, params } = compileSql(strings, values);
    return (await tx.query<T>(text, params)).rows;
  };
  exec.unsafe = async <T extends Row = Row>(q: string, p?: readonly unknown[]): Promise<T[]> =>
    (await tx.query<T>(q, p ? [...p] : undefined)).rows;
  return exec;
}

async function createPgliteSql(): Promise<PluginSql & { close(): Promise<void> }> {
  const db = new PGlite("memory://");
  await db.waitReady;
  const sql = (async <T extends Row = Row>(
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<T[]> => {
    const { text, params } = compileSql(strings, values);
    return (await db.query<T>(text, params)).rows;
  }) as PluginSql & { close(): Promise<void> };
  sql.unsafe = async <T extends Row = Row>(q: string, p?: readonly unknown[]): Promise<T[]> =>
    (await db.query<T>(q, p ? [...p] : undefined)).rows;
  sql.begin = <T>(fn: (tx: PluginSql) => Promise<T>): Promise<T> =>
    db.transaction((tx) => fn(wrapTx(tx)));
  sql.close = () => db.close();
  for (const ddl of HARNESS_PERSISTENCE_DDL) await sql.unsafe(ddl);
  return sql;
}

function sseResponse(
  chunks: readonly unknown[],
  opts?: { firstDelayMs?: number; endDelayMs?: number; keepAlivesBeforeEnd?: boolean },
): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      for (let i = 0; i < chunks.length; i++) {
        if (i === 0 && opts?.firstDelayMs) await delay(opts.firstDelayMs);
        if (i === chunks.length - 1 && opts?.endDelayMs) await delay(opts.endDelayMs);
        ctrl.enqueue(enc.encode(`data: ${JSON.stringify(chunks[i])}\n\n`));
      }
      ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
      ctrl.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function anthropicSseResponse(events: readonly { event: string; data: unknown }[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const ev of events) {
        ctrl.enqueue(enc.encode(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`));
      }
      ctrl.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function textChunks(
  text: string,
  opts?: { reasoning?: string; usage?: Record<string, unknown> },
): unknown[] {
  const chunks: unknown[] = [];
  if (opts?.reasoning) {
    chunks.push({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", reasoning_content: opts.reasoning },
          finish_reason: null,
        },
      ],
    });
  }
  chunks.push(
    {
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    },
    {
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    },
  );
  if (opts?.usage) {
    chunks.push({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      choices: [],
      usage: opts.usage,
    });
  }
  return chunks;
}

function toolCallChunks(
  calls: readonly { id: string; name: string; args: Record<string, unknown> }[],
  usage: Record<string, unknown> = { prompt_tokens: 100, completion_tokens: 25 },
): unknown[] {
  return [
    ...calls.map((c, idx) => ({
      id: "chatcmpl-tools",
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            ...(idx === 0 ? { role: "assistant" } : {}),
            tool_calls: [
              {
                index: idx,
                id: c.id,
                type: "function",
                function: { name: c.name, arguments: JSON.stringify(c.args) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })),
    {
      id: "chatcmpl-tools",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    },
    { id: "chatcmpl-tools", object: "chat.completion.chunk", choices: [], usage },
  ];
}

function baseSpec(overrides: Partial<HarnessSessionSpec> = {}): HarnessSessionSpec {
  return {
    sessionId: "sess-conformance-1",
    role: "worker",
    model: { id: "mock-model" },
    provider: {
      id: "mock-openai",
      authKind: "api_key",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1/mock-v1",
    },
    credentials: async () => ({ apiKey: "mock-test-key" }),
    instructions: "You are a conformance test worker.",
    tools: [],
    ...overrides,
  };
}

async function collectEvents(iter: AsyncIterable<HarnessEvent>): Promise<HarnessEvent[]> {
  const out: HarnessEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

function decodeBody(body: RequestInit["body"]): Record<string, unknown> {
  const text =
    typeof body === "string"
      ? body
      : body instanceof Uint8Array
        ? new TextDecoder().decode(body)
        : "";
  return JSON.parse(text) as Record<string, unknown>;
}

export function runHarnessConformanceSuite(
  label: string,
  makePlugin: (opts?: LibfxHarnessOptions) => HarnessPlugin,
) {
  describe(`HarnessPlugin conformance: ${label}`, () => {
    it("declares capabilities and auth support matrix cleanly", async () => {
      const plugin = makePlugin();
      assert.equal(plugin.id, "libfx");
      assert.equal(plugin.name, "libfx");
      assert.equal(plugin.version, LIBFX_PIN);
      assert.deepEqual(plugin.capabilities, {
        tools: "host_fn",
        steering: "live",
        durableResume: true,
        interactiveTerminal: false,
        compactionControl: "native_only",
        supportsResearch: true,
      });
      for (const kind of [
        "api_key",
        "gateway",
        "chatgpt_plan",
        "grok_plan",
        "local_http",
        "service_account",
      ] as const) {
        assert.equal(plugin.supportsAuth(kind), true, `expected supportsAuth(${kind}) === true`);
      }
      assert.equal(plugin.supportsAuth("claude_subscription"), false);
      await assert.rejects(
        () =>
          plugin.openSession(
            baseSpec({
              provider: { id: "claude-sub", authKind: "claude_subscription", apiShape: "plan" },
            }),
          ),
        /claude_subscription/,
      );
    });

    it("streams text_delta + reasoning_delta with native reasoningEfforts and publishes LIVE events", async () => {
      let capturedBody: Record<string, unknown> | undefined;
      const liveEvents: { subject: string; event: HarnessEvent }[] = [];
      const plugin = makePlugin({
        runId: "run-live-42",
        onLiveEvent(subject, event) {
          liveEvents.push({ subject, event });
        },
        async fetch(_url, init) {
          capturedBody = decodeBody(init.body);
          return sseResponse(
            textChunks("final answer", {
              reasoning: "chain of thought",
              usage: {
                prompt_tokens: 400,
                completion_tokens: 60,
                prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 50 },
                completion_tokens_details: { reasoning_tokens: 25 },
              },
            }),
          );
        },
      });

      const session = await plugin.openSession(
        baseSpec({ model: { id: "reasoning-model", effort: "high" } }),
      );
      try {
        const events = await collectEvents(session.runTurn("solve it"));
        const text = events
          .filter((e) => e.type === "text_delta")
          .map((e) => e.delta)
          .join("");
        const reasoning = events
          .filter((e) => e.type === "reasoning_delta")
          .map((e) => e.delta)
          .join("");
        const usageEv = events.find((e) => e.type === "model_usage");
        const endEv = events.find((e) => e.type === "turn_end");

        assert.equal(capturedBody?.reasoning_effort, "high");
        assert.equal(text, "final answer");
        assert.equal(reasoning, "chain of thought");
        assert.ok(usageEv && usageEv.type === "model_usage");
        assert.equal(usageEv.usage.tokensIn, 400);
        assert.equal(usageEv.usage.tokensOut, 60);
        assert.equal(usageEv.usage.cachedIn, 200);
        assert.equal(usageEv.usage.cacheWriteIn, 50);
        assert.equal(usageEv.usage.reasoning, 25);
        assert.deepEqual(endEv, { type: "turn_end", stopReason: "end_turn" });

        const expectedSubject = runLiveSubject("run-live-42", "harness");
        assert.equal(expectedSubject, "t.run.run-live-42.live.harness");
        assert.equal(liveEvents.length, events.length);
        assert.ok(liveEvents.every((entry) => entry.subject === expectedSubject));
        assert.deepEqual(
          liveEvents.map((e) => e.event.type),
          events.map((e) => e.type),
        );
      } finally {
        await session.close();
      }
    });

    it("runs read tools in parallel, serializes write tools, and spills >60 KiB UTF-8 tool output into readable virtual buffer", async () => {
      const scratchDir = await mkdtemp(join(tmpdir(), "thermite-libfx-scratch-"));
      let readActive = 0;
      let readMax = 0;
      let writeActive = 0;
      let writeMax = 0;
      let step = 0;
      let dumpRequestText = "";
      let readbackRequestText = "";

      // Payload > 65,536 bytes full of 4-byte emoji + 3-byte CJK so naive slicing would split codepoints.
      const hugePayload = `HEADER_LINE_0\n${"🚀漢\n".repeat(10_000)}TAIL_SENTINEL_END`;
      assert.ok(new TextEncoder().encode(hugePayload).byteLength > 65_536);

      const tools: HarnessTool[] = [
        {
          name: "read_metric",
          description: "Read-only parallel probe",
          inputSchema: { type: "object", properties: { k: { type: "string" } }, required: ["k"] },
          idempotent: true,
          writes: false,
          async execute(input) {
            readActive++;
            readMax = Math.max(readMax, readActive);
            await delay(30);
            readActive--;
            return `val:${(input as { k: string }).k}`;
          },
        },
        {
          name: "write_patch",
          description: "Mutating serialized write",
          inputSchema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] },
          idempotent: false,
          writes: true,
          async execute(input) {
            writeActive++;
            writeMax = Math.max(writeMax, writeActive);
            await delay(25);
            writeActive--;
            return `wrote:${(input as { n: number }).n}`;
          },
        },
        {
          name: "dump_log",
          description: "Emits huge UTF-8 output",
          inputSchema: { type: "object", properties: {} },
          idempotent: true,
          writes: false,
          async execute() {
            return hugePayload;
          },
        },
      ];

      const plugin = makePlugin({
        scratchDir,
        async fetch(_url, init) {
          step++;
          if (step === 1) {
            return sseResponse(
              toolCallChunks([
                { id: "r1", name: "read_metric", args: { k: "a" } },
                { id: "r2", name: "read_metric", args: { k: "b" } },
              ]),
            );
          }
          if (step === 2) {
            return sseResponse(
              toolCallChunks([
                { id: "w1", name: "write_patch", args: { n: 1 } },
                { id: "w2", name: "write_patch", args: { n: 2 } },
              ]),
            );
          }
          if (step === 3) {
            return sseResponse(toolCallChunks([{ id: "big_1", name: "dump_log", args: {} }]));
          }
          if (step === 4) {
            dumpRequestText = new TextDecoder().decode(init.body as Uint8Array);
            return sseResponse(
              toolCallChunks([
                {
                  id: "rd_1",
                  name: "read_tool_output",
                  args: { bufferId: "buffer://tool-output/big_1", offset: 10_000, limit: 5 },
                },
              ]),
            );
          }
          readbackRequestText = new TextDecoder().decode(init.body as Uint8Array);
          return sseResponse(textChunks("tools verified"));
        },
      });

      const session = await plugin.openSession(baseSpec({ tools }));
      try {
        const events = await collectEvents(session.runTurn("run tool suite"));
        const bigEnd = events.find((e) => e.type === "tool_end" && e.callId === "big_1");
        assert.ok(bigEnd && bigEnd.type === "tool_end");
        assert.equal(bigEnd.isError, false, "60 KiB cap must prevent libfx 64 KiB hard error");
        assert.equal(readMax, 2, "idempotent read tools must execute in parallel");
        assert.equal(writeMax, 1, "writes:true tools must serialize");

        assert.ok(
          dumpRequestText.includes("buffer://tool-output/big_1"),
          "model should receive virtual buffer pointer instead of jailed host scratchDir path",
        );
        assert.equal(
          dumpRequestText.includes(scratchDir),
          false,
          "must not leak host scratchDir path to model",
        );
        assert.ok(dumpRequestText.includes("HEADER_LINE_0"), "truncated snippet preserves head");
        assert.ok(
          dumpRequestText.includes("TAIL_SENTINEL_END"),
          "truncated snippet preserves tail",
        );
        assert.ok(
          readbackRequestText.includes("TAIL_SENTINEL_END"),
          "read_tool_output must read spilled lines safely inside the session",
        );

        // Also unit-verify capToolOutput byte bound & zero replacement chars directly (including legacy scratchDir opt-in).
        const capped = String(await capToolOutput(hugePayload, { callId: "u1", scratchDir }));
        assert.ok(new TextEncoder().encode(capped).byteLength <= HOST_TOOL_CAP_BYTES);
        assert.equal(capped.includes("\uFFFD"), false);
        const overflowFile = join(scratchDir, "tool-u1.txt");
        assert.equal(await readFile(overflowFile, "utf8"), hugePayload);
      } finally {
        await session.close();
        await rm(scratchDir, { recursive: true, force: true });
      }
    });

    it("injects live steer() mid-turn into the next model call and queues steer() when idle", async () => {
      let modelCalls = 0;
      const bodies: string[] = [];
      let releaseTool!: () => void;
      const toolStarted = new Promise<void>((resolve) => {
        releaseTool = resolve;
      });
      let finishTool!: () => void;
      const waitTool = new Promise<void>((resolve) => {
        finishTool = resolve;
      });

      const plugin = makePlugin({
        async fetch(_url, init) {
          modelCalls++;
          const text = new TextDecoder().decode(init.body as Uint8Array);
          bodies.push(text);
          if (modelCalls === 1) {
            return sseResponse(toolCallChunks([{ id: "tc_steer", name: "slow_step", args: {} }]));
          }
          return sseResponse(textChunks(`done-${modelCalls}`));
        },
      });

      const session = await plugin.openSession(
        baseSpec({
          tools: [
            {
              name: "slow_step",
              description: "Waits for steer",
              inputSchema: { type: "object", properties: {} },
              idempotent: true,
              async execute() {
                releaseTool();
                await waitTool;
                return "step-ok";
              },
            },
          ],
        }),
      );

      try {
        // Idle steer queues for the next turn.
        const queued = await session.steer("PRE-TURN CONTEXT", "steer-queued");
        assert.deepEqual(queued, { id: "steer-queued", mode: "queued" });

        const turnPromise = collectEvents(session.runTurn("start work"));
        await toolStarted;
        const live = await session.steer("LIVE PIVOT TO PLAN B", "steer-live-1");
        assert.deepEqual(live, { id: "steer-live-1", mode: "live" });
        finishTool();

        const events = await turnPromise;
        assert.deepEqual(
          events.find((e) => e.type === "turn_end"),
          { type: "turn_end", stopReason: "end_turn" },
        );
        assert.equal(modelCalls, 2);
        assert.ok(bodies[0]?.includes("PRE-TURN CONTEXT"));
        assert.ok(bodies[1]?.includes("LIVE PIVOT TO PLAN B"));
      } finally {
        await session.close();
      }
    });

    it("supports cancel(abort), cancel(handoff) + PGlite crash-resume with 0 duplicate tools, and real FxFencedError fencing", async () => {
      const sql = await createPgliteSql();
      try {
        // 1. cancel("abort")
        let abortSeen = false;
        const abortPlugin = makePlugin({
          async fetch(_url, init) {
            await delay(500, undefined, { signal: init.signal ?? undefined }).catch(() => {
              abortSeen = true;
            });
            throw new DOMException("Aborted", "AbortError");
          },
        });
        const abortSession = await abortPlugin.openSession(
          baseSpec({ sessionId: "sess-abort-only" }),
        );
        try {
          const iter = abortSession.runTurn("hang");
          const eventsPromise = collectEvents(iter);
          await delay(25);
          await abortSession.cancel("abort");
          const evs = await eventsPromise;
          assert.equal(abortSeen, true);
          assert.deepEqual(
            evs.find((e) => e.type === "turn_end"),
            { type: "turn_end", stopReason: "cancelled" },
          );
        } finally {
          await abortSession.close();
        }

        // 2. cancel("handoff") + crash-resume on real PGlite with 0 duplicate tool runs
        const sid = "sess-pglite-durable";
        const persistenceA = createPgHarnessPersistence(sql, sid);
        let toolRuns = 0;
        let callsA = 0;
        const durableTool: HarnessTool = {
          name: "apply_once",
          description: "Must not execute twice across crash-resume",
          inputSchema: { type: "object", properties: {} },
          idempotent: true,
          async execute() {
            toolRuns++;
            return "persisted-tool-result";
          },
        };

        const pluginA = makePlugin({
          checkpointAfterBytes: 1,
          async fetch(_url, init) {
            callsA++;
            if (callsA === 1) {
              return sseResponse(toolCallChunks([{ id: "t_dur", name: "apply_once", args: {} }]));
            }
            await delay(400, undefined, { signal: init.signal ?? undefined }).catch(() => {});
            throw new DOMException("Aborted", "AbortError");
          },
        });
        const sessionA = await pluginA.openSession(
          baseSpec({ sessionId: sid, tools: [durableTool], persistence: persistenceA }),
        );
        try {
          const evsA: HarnessEvent[] = [];
          for await (const ev of sessionA.runTurn("do durable work", { turnId: "dur-1" })) {
            evsA.push(ev);
            if (ev.type === "tool_end") await sessionA.cancel("handoff");
          }
          assert.deepEqual(
            evsA.find((e) => e.type === "turn_end"),
            { type: "turn_end", stopReason: "cancelled" },
          );
        } finally {
          await sessionA.close();
        }
        assert.equal(toolRuns, 1);

        // Resume in fresh session B backed by the same PGlite tables.
        const persistenceB = createPgHarnessPersistence(sql, sid);
        let resumedBody = "";
        const pluginB = makePlugin({
          checkpointAfterBytes: 1,
          async fetch(_url, init) {
            resumedBody = new TextDecoder().decode(init.body as Uint8Array);
            return sseResponse(textChunks("resumed on pglite"));
          },
        });
        const sessionB = await pluginB.openSession(
          baseSpec({ sessionId: sid, tools: [durableTool], persistence: persistenceB }),
        );
        try {
          const evsB = await collectEvents(sessionB.runTurn("", { resume: true }));
          const textB = evsB
            .filter((e) => e.type === "text_delta")
            .map((e) => e.delta)
            .join("");
          assert.equal(textB, "resumed on pglite");
          assert.deepEqual(
            evsB.find((e) => e.type === "turn_end"),
            { type: "turn_end", stopReason: "end_turn" },
          );
          assert.equal(toolRuns, 1, "tool must NOT re-execute on resume");
          assert.ok(resumedBody.includes("persisted-tool-result"));
        } finally {
          await sessionB.close();
        }

        const loadedAfter = await createPgHarnessPersistence(sql, sid).load();
        assert.ok(loadedAfter.checkpoint, "checkpoint should be persisted in PGlite");
        assert.ok(loadedAfter.checkpoint.data instanceof Uint8Array);
        assert.equal(loadedAfter.checkpoint.data.constructor, Uint8Array);

        // 3. Stale HarnessSession opened before another writer takes over fails with FxFencedError.
        const stalePlugin = makePlugin({
          async fetch() {
            return sseResponse(textChunks("should fence"));
          },
        });
        const staleSession = await stalePlugin.openSession(
          baseSpec({ sessionId: sid, persistence: createPgHarnessPersistence(sql, sid) }),
        );
        await createPgHarnessPersistence(sql, sid).append({
          expected: loadedAfter.head,
          idempotencyKey: "takeover-writer",
          data: new Uint8Array([3, 4]),
          barrier: true,
        });
        try {
          await assert.rejects(
            () => collectEvents(staleSession.runTurn("stale write")),
            (err: unknown) =>
              err instanceof Error &&
              err.cause instanceof FxFencedError &&
              err.cause.code === "FX_FENCED",
          );
        } finally {
          await staleSession.close();
        }

        // 4. Direct PG persistence: idempotency, stale head check, and PG 23505 unique violation.
        const sidDirect = "sess-pglite-direct";
        const pDirect = createPgHarnessPersistence(sql, sidDirect);
        const first = await pDirect.append({
          expected: null,
          idempotencyKey: "idem-key-1",
          data: new Uint8Array([9, 8, 7]),
          barrier: true,
        });
        const dup = await pDirect.append({
          expected: "wrong-ignored-for-idem",
          idempotencyKey: "idem-key-1",
          data: new Uint8Array([9, 8, 7]),
          barrier: true,
        });
        assert.equal(dup.cursor, first.cursor);

        await assert.rejects(
          () =>
            pDirect.append({
              expected: null,
              idempotencyKey: "stale-direct",
              data: new Uint8Array([1]),
              barrier: true,
            }),
          (err: unknown) => err instanceof FxFencedError && err.code === "FX_FENCED",
        );

        const racingSql: PluginSql = async (strings, ...values) => {
          const joined = strings.join("?");
          if (joined.includes("INSERT INTO thermite_harness_journal")) {
            throw Object.assign(new Error("duplicate key value violates unique constraint"), {
              code: "23505",
            });
          }
          return sql(strings, ...values);
        };
        const pRace = createPgHarnessPersistence(racingSql, sidDirect);
        await assert.rejects(
          () =>
            pRace.append({
              expected: first.cursor,
              idempotencyKey: "race-writer",
              data: new Uint8Array([2]),
              barrier: true,
            }),
          (err: unknown) => err instanceof FxFencedError && err.code === "FX_FENCED",
        );
      } finally {
        await sql.close();
      }
    });

    it("meters TTFT, callMs, and OpenAI/DeepSeek/OpenRouter/flat usage preserving null vs 0", async () => {
      // Direct unit coverage for all usage shapes & null-vs-0 fidelity.
      assert.deepEqual(
        extractUsageObject({
          prompt_tokens: 1000,
          completion_tokens: 150,
          prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 120 },
          completion_tokens_details: { reasoning_tokens: 40 },
        }),
        {
          tokensIn: 1000,
          tokensOut: 150,
          cachedIn: 600,
          cacheWriteIn: 120,
          reasoning: 40,
          costUsd: null,
        },
      );
      assert.deepEqual(
        extractUsageObject({
          completion_tokens: 55,
          prompt_cache_hit_tokens: 700,
          prompt_cache_miss_tokens: 300,
        }),
        {
          tokensIn: 1000,
          tokensOut: 55,
          cachedIn: 700,
          cacheWriteIn: null,
          reasoning: null,
          costUsd: null,
        },
      );
      assert.deepEqual(
        extractUsageObject({
          prompt_tokens: 900,
          completion_tokens: 80,
          cache_read_input_tokens: 400,
          cache_creation_input_tokens: 200,
          reasoning_tokens: 0,
        }),
        {
          tokensIn: 900,
          tokensOut: 80,
          cachedIn: 400,
          cacheWriteIn: 200,
          reasoning: 0,
          costUsd: null,
        },
      );
      assert.deepEqual(
        extractUsageObject({
          input_tokens: 800,
          output_tokens: 90,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 100 },
          output_tokens_details: { reasoning_tokens: 15 },
        }),
        {
          tokensIn: 800,
          tokensOut: 90,
          cachedIn: 0,
          cacheWriteIn: 100,
          reasoning: 15,
          costUsd: null,
        },
      );
      assert.deepEqual(
        extractUsageObject({
          prompt_tokens: 300,
          completion_tokens: 20,
          cache_read_tokens: 100,
          cache_write_tokens: 50,
        }),
        {
          tokensIn: 300,
          tokensOut: 20,
          cachedIn: 100,
          cacheWriteIn: 50,
          reasoning: null,
          costUsd: null,
        },
      );
      assert.deepEqual(extractUsageObject({ prompt_tokens: 250, completion_tokens: 10 }), {
        tokensIn: 250,
        tokensOut: 10,
        cachedIn: null,
        cacheWriteIn: null,
        reasoning: null,
        costUsd: null,
      });
      // Provider-reported cost extraction: u.cost / u.total_cost / u.cost_usd (finite >= 0 only; null otherwise)
      assert.equal(
        extractUsageObject({ prompt_tokens: 100, completion_tokens: 20, cost: 0.0042 }).costUsd,
        0.0042,
      );
      assert.equal(
        extractUsageObject({ prompt_tokens: 100, completion_tokens: 20, total_cost: 0.015 })
          .costUsd,
        0.015,
      );
      assert.equal(
        extractUsageObject({ prompt_tokens: 100, completion_tokens: 20, cost_usd: 0 }).costUsd,
        0,
      );
      assert.equal(
        extractUsageObject({
          prompt_tokens: 100,
          completion_tokens: 20,
          cost: -0.05,
          total_cost: Number.NaN,
          cost_usd: 0.009,
        }).costUsd,
        0.009,
      );
      assert.equal(
        extractUsageObject({
          prompt_tokens: 100,
          completion_tokens: 20,
          cost: -1,
          total_cost: Number.POSITIVE_INFINITY,
          cost_usd: "0.02",
        }).costUsd,
        null,
      );

      // End-to-end through HarnessSession with DeepSeek + explicit 0 vs null + TTFT/callMs timing.
      let call = 0;
      const plugin = makePlugin({
        async fetch() {
          call++;
          if (call === 1) {
            return sseResponse(
              textChunks("deepseek metered", {
                usage: {
                  prompt_tokens: 1000,
                  completion_tokens: 50,
                  prompt_cache_hit_tokens: 750,
                  prompt_cache_miss_tokens: 250,
                },
              }),
              { firstDelayMs: 30, endDelayMs: 25 },
            );
          }
          return sseResponse(
            textChunks("zero vs null", {
              usage: {
                prompt_tokens: 200,
                completion_tokens: 30,
                cached_tokens: 0,
              },
            }),
          );
        },
      });
      const session = await plugin.openSession(baseSpec());
      try {
        const evs1 = await collectEvents(session.runTurn("measure 1"));
        const u1 = evs1.find((e) => e.type === "model_usage");
        assert.ok(u1 && u1.type === "model_usage");
        assert.equal(u1.usage.tokensIn, 1000);
        assert.equal(u1.usage.tokensOut, 50);
        assert.equal(u1.usage.cachedIn, 750);
        assert.equal(u1.usage.cacheWriteIn, null);
        assert.equal(u1.usage.reasoning, null);
        assert.ok(u1.usage.firstTokenMs !== null && u1.usage.firstTokenMs >= 20);
        assert.ok(u1.usage.callMs !== null && u1.usage.callMs >= u1.usage.firstTokenMs + 15);

        const evs2 = await collectEvents(session.runTurn("measure 2"));
        const u2 = evs2.find((e) => e.type === "model_usage");
        assert.ok(u2 && u2.type === "model_usage");
        assert.equal(u2.usage.cachedIn, 0);
        assert.equal(u2.usage.cacheWriteIn, null);
        assert.equal(u2.usage.reasoning, null);
      } finally {
        await session.close();
      }
    });

    it("translates Anthropic Messages with cache_control breakpoints, thinking + signature replay, tools, and cache telemetry", async () => {
      const captured: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
      let call = 0;

      const plugin = makePlugin({
        async fetch(url, init) {
          call++;
          captured.push({ url, headers: new Headers(init.headers), body: decodeBody(init.body) });
          if (call === 1) {
            return anthropicSseResponse([
              {
                event: "message_start",
                data: {
                  type: "message_start",
                  message: {
                    id: "msg_anth_1",
                    model: "claude-sonnet-4-6",
                    usage: {
                      input_tokens: 100,
                      output_tokens: 1,
                      cache_read_input_tokens: 600,
                      cache_creation_input_tokens: 300,
                    },
                  },
                },
              },
              {
                event: "content_block_start",
                data: {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "thinking", thinking: "" },
                },
              },
              {
                event: "content_block_delta",
                data: {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "thinking_delta", thinking: "checking tool" },
                },
              },
              {
                event: "content_block_delta",
                data: {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "signature_delta", signature: "sig_abc_123" },
                },
              },
              { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
              {
                event: "content_block_start",
                data: {
                  type: "content_block_start",
                  index: 1,
                  content_block: { type: "tool_use", id: "toolu_01", name: "lookup", input: {} },
                },
              },
              {
                event: "content_block_delta",
                data: {
                  type: "content_block_delta",
                  index: 1,
                  delta: { type: "input_json_delta", partial_json: '{"q":"pi"}' },
                },
              },
              { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
              {
                event: "message_delta",
                data: {
                  type: "message_delta",
                  delta: { stop_reason: "tool_use" },
                  usage: { output_tokens: 45 },
                },
              },
              { event: "message_stop", data: { type: "message_stop" } },
            ]);
          }
          return anthropicSseResponse([
            {
              event: "message_start",
              data: {
                type: "message_start",
                message: {
                  id: "msg_anth_2",
                  model: "claude-sonnet-4-6",
                  usage: {
                    input_tokens: 50,
                    output_tokens: 1,
                    cache_read_input_tokens: 950,
                    cache_creation_input_tokens: 0,
                  },
                },
              },
            },
            {
              event: "content_block_start",
              data: {
                type: "content_block_start",
                index: 0,
                content_block: { type: "text", text: "" },
              },
            },
            {
              event: "content_block_delta",
              data: {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: "pi is 3.14159" },
              },
            },
            { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
            {
              event: "message_delta",
              data: {
                type: "message_delta",
                delta: { stop_reason: "end_turn" },
                usage: { output_tokens: 12 },
              },
            },
            { event: "message_stop", data: { type: "message_stop" } },
          ]);
        },
      });

      const session = await plugin.openSession(
        baseSpec({
          model: { id: "claude-sonnet-4-6", effort: "medium" },
          provider: {
            id: "anthropic-direct",
            authKind: "api_key",
            apiShape: "anthropic_messages",
            baseUrl: "https://api.anthropic.com/v1",
          },
          credentials: async () => ({ apiKey: "mock-anth-key" }),
          instructions: "Be concise.",
          tools: [
            {
              name: "lookup",
              description: "Looks up constants",
              inputSchema: {
                type: "object",
                properties: { q: { type: "string" } },
                required: ["q"],
              },
              idempotent: true,
              async execute(input) {
                return `result:${(input as { q: string }).q}=3.14159`;
              },
            },
          ],
        }),
      );

      try {
        const events = await collectEvents(session.runTurn("what is pi?"));
        const reasoning = events
          .filter((e) => e.type === "reasoning_delta")
          .map((e) => e.delta)
          .join("");
        const text = events
          .filter((e) => e.type === "text_delta")
          .map((e) => e.delta)
          .join("");
        const usages = events.filter((e) => e.type === "model_usage").map((e) => e.usage);

        assert.equal(reasoning, "checking tool");
        assert.equal(text, "pi is 3.14159");
        assert.equal(captured.length, 2);

        // Verify call 1 headers, URL, cache_control breakpoints, and thinking config.
        const req1 = captured[0];
        assert.ok(req1);
        assert.equal(req1.url, "https://api.anthropic.com/v1/messages");
        assert.equal(req1.headers.get("x-api-key"), "mock-anth-key");
        assert.equal(req1.headers.get("authorization"), null);
        assert.equal(req1.headers.get("anthropic-version"), "2023-06-01");
        assert.deepEqual(req1.body.thinking, { type: "enabled", budget_tokens: 8192 });
        const sys1 = req1.body.system as Record<string, unknown>[];
        assert.deepEqual(sys1.at(-1)?.cache_control, { type: "ephemeral" });
        const tools1 = req1.body.tools as Record<string, unknown>[];
        assert.deepEqual(tools1.at(-1)?.cache_control, { type: "ephemeral" });
        const msgs1 = req1.body.messages as { role: string; content: Record<string, unknown>[] }[];
        assert.deepEqual(msgs1.at(-1)?.content.at(-1)?.cache_control, { type: "ephemeral" });

        // Verify call 2 replays signed thinking block + tool_use + tool_result with cache_control.
        const req2 = captured[1];
        assert.ok(req2);
        const msgs2 = req2.body.messages as { role: string; content: Record<string, unknown>[] }[];
        const assistantMsg = msgs2.find((m) => m.role === "assistant");
        assert.ok(assistantMsg);
        assert.deepEqual(assistantMsg.content[0], {
          type: "thinking",
          thinking: "checking tool",
          signature: "sig_abc_123",
        });
        assert.equal(assistantMsg.content[1]?.type, "tool_use");
        const toolResMsg = msgs2.at(-1);
        assert.equal(toolResMsg?.role, "user");
        assert.equal(toolResMsg?.content[0]?.type, "tool_result");
        assert.equal(toolResMsg?.content[0]?.tool_use_id, "toolu_01");
        assert.deepEqual(toolResMsg?.content.at(-1)?.cache_control, { type: "ephemeral" });

        // Verify telemetry captures cache_read_input_tokens & cache_creation_input_tokens.
        assert.equal(usages.length, 2);
        assert.equal(usages[0]?.tokensIn, 1000);
        assert.equal(usages[0]?.cachedIn, 600);
        assert.equal(usages[0]?.cacheWriteIn, 300);
        assert.equal(usages[1]?.tokensIn, 1000);
        assert.equal(usages[1]?.cachedIn, 950);
        assert.equal(usages[1]?.cacheWriteIn, 0);
      } finally {
        await session.close();
      }
    });

    it("supports non-loopback LAN HTTP targets both authed and keyless", async () => {
      const observed: { url: string; auth: string | null }[] = [];
      const mockFetch: FxFetch = async (url, init) => {
        observed.push({ url, auth: new Headers(init.headers).get("authorization") });
        return sseResponse(textChunks("lan ok"));
      };
      const plugin = makePlugin({ fetch: mockFetch });
      const lanProvider = {
        id: "local-vllm",
        authKind: "local_http" as const,
        apiShape: "openai_chat" as const,
        baseUrl: "http://192.0.2.10:8080/v1",
      };

      const authed = await plugin.openSession(
        baseSpec({ provider: lanProvider, credentials: async () => ({ apiKey: "lan-secret" }) }),
      );
      try {
        const evs = await collectEvents(authed.runTurn("hi authed"));
        assert.deepEqual(
          evs.find((e) => e.type === "turn_end"),
          { type: "turn_end", stopReason: "end_turn" },
        );
      } finally {
        await authed.close();
      }

      const keyless = await plugin.openSession(
        baseSpec({ provider: lanProvider, credentials: async () => ({}) }),
      );
      try {
        const evs = await collectEvents(keyless.runTurn("hi keyless"));
        assert.deepEqual(
          evs.find((e) => e.type === "turn_end"),
          { type: "turn_end", stopReason: "end_turn" },
        );
      } finally {
        await keyless.close();
      }

      assert.deepEqual(observed, [
        { url: "http://192.0.2.10:8080/v1/chat/completions", auth: "Bearer lan-secret" },
        { url: "http://192.0.2.10:8080/v1/chat/completions", auth: null },
      ]);
    });

    it("honors Retry-After + emits provider_wait, stops on bounded retries, fails fast on 401/403, and aborts on stallMs", async () => {
      // Verify both integer and HTTP-date Retry-After parsing.
      assert.equal(parseRetryAfterMs("3", 1000), 3000);
      assert.equal(parseRetryAfterMs("0", 1000), 0);
      const futureIso = new Date(Date.now() + 2000).toUTCString();
      const parsedDate = parseRetryAfterMs(futureIso, Date.now());
      assert.ok(parsedDate !== null && parsedDate >= 500 && parsedDate <= 3500);

      // 1. 429 retry with Retry-After -> emits provider_wait and succeeds.
      let retryCalls = 0;
      const retryPlugin = makePlugin({
        maxRetries: 2,
        retryBaseDelayMs: 10,
        async fetch() {
          retryCalls++;
          if (retryCalls === 1) {
            return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
          }
          if (retryCalls === 2) {
            const soon = new Date(Date.now() + 25).toUTCString();
            return new Response("rate limited date", {
              status: 429,
              headers: { "retry-after": soon },
            });
          }
          return sseResponse(textChunks("recovered"));
        },
      });
      const retrySession = await retryPlugin.openSession(baseSpec());
      try {
        const evs = await collectEvents(retrySession.runTurn("retry me"));
        const waits = evs.filter((e) => e.type === "provider_wait");
        assert.equal(retryCalls, 3);
        assert.equal(waits.length, 2);
        assert.ok(
          waits.every((w) => w.reason.includes("429") && !Number.isNaN(Date.parse(w.untilIso))),
        );
        assert.deepEqual(
          evs.find((e) => e.type === "turn_end"),
          { type: "turn_end", stopReason: "end_turn" },
        );
      } finally {
        await retrySession.close();
      }

      // 2. Bounded retries stop cleanly after 1 + maxRetries on persistent 500.
      let errCalls = 0;
      const boundedPlugin = makePlugin({
        maxRetries: 2,
        retryBaseDelayMs: 5,
        async fetch() {
          errCalls++;
          return new Response("upstream down", { status: 500 });
        },
      });
      const boundedSession = await boundedPlugin.openSession(baseSpec());
      try {
        const evs = await collectEvents(boundedSession.runTurn("keep failing"));
        const end = evs.find((e) => e.type === "turn_end");
        assert.equal(errCalls, 3);
        assert.ok(end && end.type === "turn_end" && end.stopReason === "error");
        assert.ok(end.error?.includes("500"));
      } finally {
        await boundedSession.close();
      }

      // 3. Instant fail (0 retries) on 401 and 403.
      for (const status of [401, 403]) {
        let authCalls = 0;
        const authPlugin = makePlugin({
          maxRetries: 3,
          async fetch() {
            authCalls++;
            return new Response("unauthorized", { status });
          },
        });
        const authSession = await authPlugin.openSession(baseSpec());
        try {
          const evs = await collectEvents(authSession.runTurn("auth fail"));
          const end = evs.find((e) => e.type === "turn_end");
          assert.equal(authCalls, 1, `HTTP ${status} must fail fast with 0 retries`);
          assert.ok(end && end.type === "turn_end" && end.stopReason === "error");
          assert.ok(end.error?.includes(String(status)));
        } finally {
          await authSession.close();
        }
      }

      // 4. stallMs aborts stalled stream (even when keep-alive comments trickle in).
      const stallPlugin = makePlugin({
        async fetch(_url, init) {
          const enc = new TextEncoder();
          let cancelled = false;
          const stream = new ReadableStream<Uint8Array>({
            async start(ctrl) {
              ctrl.enqueue(enc.encode(": keep-alive\n\n"));
              await delay(400, undefined, { signal: init.signal ?? undefined }).catch(() => {});
              if (!cancelled && !init.signal?.aborted) ctrl.close();
            },
            cancel() {
              cancelled = true;
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        },
      });
      const stallSession = await stallPlugin.openSession(baseSpec());
      try {
        const started = Date.now();
        const evs = await collectEvents(stallSession.runTurn("stall", { limits: { stallMs: 45 } }));
        const elapsed = Date.now() - started;
        const end = evs.find((e) => e.type === "turn_end");
        assert.ok(elapsed < 350, `expected stall abort < 350ms, took ${elapsed}ms`);
        assert.ok(end && end.type === "turn_end" && end.stopReason === "error");
        assert.ok(end.error?.toLowerCase().includes("stalled"));
      } finally {
        await stallSession.close();
      }
    });

    it("enforces maxTurns, maxTokens, and wallMs synchronously with zero wasted extra calls", async () => {
      const loopTool: HarnessTool = {
        name: "next_step",
        description: "Loops",
        inputSchema: { type: "object", properties: {} },
        idempotent: true,
        async execute() {
          return "ok";
        },
      };

      // 1. maxTurns = 2 -> exactly 2 calls, stopReason: "turns_limit".
      let turnCalls = 0;
      const turnsPlugin = makePlugin({
        async fetch() {
          turnCalls++;
          return sseResponse(
            toolCallChunks([{ id: `tc_${turnCalls}`, name: "next_step", args: {} }]),
          );
        },
      });
      const turnsSession = await turnsPlugin.openSession(baseSpec({ tools: [loopTool] }));
      try {
        const evs = await collectEvents(turnsSession.runTurn("loop", { limits: { maxTurns: 2 } }));
        assert.equal(turnCalls, 2);
        assert.deepEqual(
          evs.find((e) => e.type === "turn_end"),
          {
            type: "turn_end",
            stopReason: "turns_limit",
          },
        );
      } finally {
        await turnsSession.close();
      }

      // 2. maxTokens = 500 -> call 1 uses 600 tokens -> 0 wasted 2nd call, stopReason: "token_limit".
      let tokenCalls = 0;
      const tokenPlugin = makePlugin({
        async fetch() {
          tokenCalls++;
          return sseResponse(
            toolCallChunks([{ id: `tk_${tokenCalls}`, name: "next_step", args: {} }], {
              prompt_tokens: 450,
              completion_tokens: 150,
            }),
          );
        },
      });
      const tokenSession = await tokenPlugin.openSession(baseSpec({ tools: [loopTool] }));
      try {
        const evs = await collectEvents(
          tokenSession.runTurn("spend", { limits: { maxTokens: 500 } }),
        );
        assert.equal(tokenCalls, 1);
        assert.deepEqual(
          evs.find((e) => e.type === "turn_end"),
          {
            type: "turn_end",
            stopReason: "token_limit",
          },
        );
      } finally {
        await tokenSession.close();
      }

      // 3. wallMs = 50 -> aborts promptly, stopReason: "wall_limit".
      const wallPlugin = makePlugin({
        async fetch(_url, init) {
          await delay(500, undefined, { signal: init.signal ?? undefined }).catch(() => {});
          throw new DOMException("Aborted", "AbortError");
        },
      });
      const wallSession = await wallPlugin.openSession(baseSpec());
      try {
        const t0 = Date.now();
        const evs = await collectEvents(wallSession.runTurn("slow", { limits: { wallMs: 50 } }));
        assert.ok(Date.now() - t0 < 350);
        assert.deepEqual(
          evs.find((e) => e.type === "turn_end"),
          {
            type: "turn_end",
            stopReason: "wall_limit",
          },
        );
      } finally {
        await wallSession.close();
      }
    });

    it("aborts open SSE streams promptly on post-header signal, handles early for-await break, propagates onJson throws, and errors on Anthropic SSE event: error", async () => {
      const enc = new TextEncoder();

      // 1. Post-header AbortSignal in createStallGuardFetch aborts immediately without waiting stallMs.
      let stallTriggered = 0;
      const stalledFetch = createStallGuardFetch(
        async (_url, init) => {
          let closed = false;
          const stream = new ReadableStream<Uint8Array>({
            async start(ctrl) {
              ctrl.enqueue(enc.encode(": keep-alive\n\n"));
              await delay(800, undefined, { signal: init.signal ?? undefined }).catch(() => {});
              if (!closed && !init.signal?.aborted) ctrl.close();
            },
            cancel() {
              closed = true;
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        },
        600,
        () => {
          stallTriggered++;
        },
      );
      const ac = new AbortController();
      const abortTimer = setTimeout(
        () => ac.abort(new DOMException("caller abort", "AbortError")),
        40,
      );
      const abortT0 = Date.now();
      try {
        const res = await stalledFetch("https://api.example.test/v1/chat/completions", {
          method: "POST",
          headers: {},
          signal: ac.signal,
        });
        assert.ok(res.body);
        const reader = res.body.getReader();
        await assert.rejects(
          async () => {
            for (;;) {
              const { done } = await reader.read();
              if (done) break;
            }
          },
          (err: unknown) => err instanceof Error && /caller abort/i.test(err.message),
        );
      } finally {
        clearTimeout(abortTimer);
      }
      assert.ok(
        Date.now() - abortT0 < 300,
        `expected <300ms abort, took ${Date.now() - abortT0}ms`,
      );
      assert.equal(stallTriggered, 0, "caller abort must not trigger stall callback");

      // 2. Early `for await` break in runTurn() cancels cleanly with zero unhandled ERR_INVALID_STATE.
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      const breakPlugin = makePlugin({
        async fetch() {
          const stream = new ReadableStream<Uint8Array>({
            async start(ctrl) {
              const mk = (content: string) =>
                `data: ${JSON.stringify({
                  id: "chatcmpl-brk",
                  object: "chat.completion.chunk",
                  model: "gpt-4o-mini",
                  choices: [
                    { index: 0, delta: { role: "assistant", content }, finish_reason: null },
                  ],
                })}\n\n`;
              ctrl.enqueue(enc.encode(mk("first")));
              await delay(25);
              ctrl.enqueue(enc.encode(mk("second")));
              ctrl.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({
                    id: "chatcmpl-brk",
                    object: "chat.completion.chunk",
                    model: "gpt-4o-mini",
                    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                  })}\n\ndata: [DONE]\n\n`,
                ),
              );
              ctrl.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        },
      });
      const breakSession = await breakPlugin.openSession(baseSpec());
      try {
        const seen: HarnessEvent[] = [];
        for await (const ev of breakSession.runTurn("stream and break")) {
          seen.push(ev);
          if (ev.type === "text_delta") break;
        }
        assert.equal(seen.filter((e) => e.type === "text_delta").length, 1);
        await delay(80);
        assert.deepEqual(unhandled, [], "early for-await break must not cause unhandled rejection");
      } finally {
        process.off("unhandledRejection", onUnhandled);
        await breakSession.close();
      }

      // 3. feedSseLines & createSseUsageFetch skip malformed frames but propagate callback throws.
      const validSeen: Record<string, unknown>[] = [];
      const okFeed = feedSseLines((p) => validSeen.push(p));
      okFeed.push(enc.encode('data: {not-valid-json\n\ndata: {"ok":true}\n\n'));
      okFeed.flush();
      assert.deepEqual(validSeen, [{ ok: true }]);

      const throwingFeed = feedSseLines(() => {
        throw new Error("boom-from-onJson");
      });
      assert.throws(() => throwingFeed.push(enc.encode('data: {"x":1}\n\n')), /boom-from-onJson/);

      const throwingUsageFetch = createSseUsageFetch(
        async () => sseResponse([{ usage: { prompt_tokens: 10, completion_tokens: 5 } }]),
        () => {
          throw new Error("boom-from-onUsage");
        },
      );
      const usageRes = await throwingUsageFetch("https://api.example.test/v1/chat/completions", {
        method: "POST",
        headers: {},
      });
      await assert.rejects(async () => usageRes.text(), /boom-from-onUsage/);

      // 4. Mid-stream Anthropic SSE `event: error` errors the translated stream & ends turn with error.
      const anthropicErrEvents = [
        {
          event: "message_start",
          data: {
            type: "message_start",
            message: { id: "msg_err", model: "claude-sonnet-4-5", usage: { input_tokens: 10 } },
          },
        },
        {
          event: "error",
          data: {
            type: "error",
            error: { type: "overloaded_error", message: "Overloaded" },
          },
        },
      ];
      const shimFetch = createAnthropicMessagesFetch(async () =>
        anthropicSseResponse(anthropicErrEvents),
      );
      const shimRes = await shimFetch("https://api.anthropic.com/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer sk-ant-test" },
        body: JSON.stringify({
          model: "claude-sonnet-4-5",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      await assert.rejects(async () => shimRes.text(), /overloaded_error: Overloaded/);

      const anthErrPlugin = makePlugin({
        async fetch() {
          return anthropicSseResponse(anthropicErrEvents);
        },
      });
      const anthErrSession = await anthErrPlugin.openSession(
        baseSpec({
          provider: {
            id: "anthropic-direct-err",
            apiShape: "anthropic_messages",
            authKind: "api_key",
            baseUrl: "https://api.anthropic.com/v1",
          },
          model: { id: "claude-sonnet-4-5" },
        }),
      );
      try {
        const evs = await collectEvents(anthErrSession.runTurn("trigger mid-stream error"));
        const end = evs.find((e) => e.type === "turn_end");
        assert.ok(end && end.type === "turn_end" && end.stopReason === "error");
        assert.ok(
          end.error?.includes("Overloaded"),
          `expected Overloaded error, got: ${end.error}`,
        );
      } finally {
        await anthErrSession.close();
      }
    });

    it("captures sanitized error body on non-retryable 4xx (400/404/422) and empty-body fallback without retrying", async () => {
      // 1. HTTP 400 JSON error.message with Bearer token redaction & 0 retries
      let calls400 = 0;
      const p400 = makePlugin({
        maxRetries: 3,
        async fetch() {
          calls400++;
          return new Response(
            JSON.stringify({
              error: {
                message: "Unsupported param for Bearer secret_token_abc1234567890",
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        },
      });
      const s400 = await p400.openSession(baseSpec());
      try {
        const evs = await collectEvents(s400.runTurn("bad request"));
        const end = evs.find((e) => e.type === "turn_end");
        assert.equal(calls400, 1);
        assert.ok(end && end.type === "turn_end" && end.stopReason === "error");
        assert.ok(
          end.error?.startsWith("Provider HTTP 400: Unsupported param for Bearer [redacted]"),
          `unexpected 400 error: ${end.error}`,
        );
        assert.equal(end.error?.includes("secret_token_abc1234567890"), false);
      } finally {
        await s400.close();
      }

      // 2. HTTP 422 JSON detail, HTTP 404 plain text, HTTP 403 empty body fallback
      const cases = [
        {
          status: 422,
          body: JSON.stringify({ detail: "Schema validation failed" }),
          expected: "Provider HTTP 422: Schema validation failed",
        },
        {
          status: 404,
          body: "model endpoint not found",
          expected: "Provider HTTP 404: model endpoint not found",
        },
        {
          status: 403,
          body: "",
          expected: "Provider refused request (HTTP 403)",
        },
      ] as const;
      for (const tc of cases) {
        let count = 0;
        const p = makePlugin({
          maxRetries: 2,
          async fetch() {
            count++;
            return new Response(tc.body, { status: tc.status });
          },
        });
        const s = await p.openSession(baseSpec());
        try {
          const evs = await collectEvents(s.runTurn(`status-${tc.status}`));
          const end = evs.find((e) => e.type === "turn_end");
          assert.equal(count, 1, `HTTP ${tc.status} must not retry`);
          assert.ok(end && end.type === "turn_end" && end.stopReason === "error");
          assert.equal(end.error, tc.expected);
        } finally {
          await s.close();
        }
      }

      // 3. Long 400 text body with JWT is redacted and capped at 280 chars
      const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789";
      const longBody = `Invalid request ${jwt} ${"x".repeat(400)}`;
      const pLong = makePlugin({
        async fetch() {
          return new Response(longBody, { status: 400 });
        },
      });
      const sLong = await pLong.openSession(baseSpec());
      try {
        const evs = await collectEvents(sLong.runTurn("long 400"));
        const end = evs.find((e) => e.type === "turn_end");
        assert.ok(end && end.type === "turn_end" && end.stopReason === "error");
        assert.ok(end.error?.startsWith("Provider HTTP 400: "));
        assert.equal(end.error?.includes(jwt), false);
        const detail = end.error.slice("Provider HTTP 400: ".length);
        assert.ok(detail.length <= 280, `detail length ${detail.length} exceeded 280`);
      } finally {
        await sLong.close();
      }

      // 4. createRetryFetch preserves 1-arg onRefused(status) and passes optional detail
      const seenStatuses: number[] = [];
      const seenPairs: Array<[number, string | undefined]> = [];
      const rf1 = createRetryFetch(
        async () => new Response(JSON.stringify({ message: "bad input" }), { status: 400 }),
        {
          onRefused: (status) => {
            seenStatuses.push(status);
          },
        },
      );
      const rf2 = createRetryFetch(
        async () => new Response(JSON.stringify({ message: "bad input" }), { status: 400 }),
        {
          onRefused: (status, detail) => {
            seenPairs.push([status, detail]);
          },
        },
      );
      await rf1("https://api.example.test/v1/chat/completions", { method: "POST", headers: {} });
      await rf2("https://api.example.test/v1/chat/completions", { method: "POST", headers: {} });
      assert.deepEqual(seenStatuses, [400]);
      assert.deepEqual(seenPairs, [[400, "bad input"]]);
    });

    it("stamps providerId, modelId, and effort onto ModelCallTelemetry and omits reasoning_effort for default", async () => {
      const capturedBodies: Array<Record<string, unknown> | undefined> = [];
      const plugin = makePlugin({
        async fetch(_url, init) {
          capturedBodies.push(decodeBody(init.body));
          return sseResponse(
            textChunks("ok", { usage: { prompt_tokens: 120, completion_tokens: 30 } }),
          );
        },
      });

      const sHigh = await plugin.openSession(
        baseSpec({
          provider: {
            id: "prv_openai_1",
            authKind: "api_key",
            apiShape: "openai_chat",
            baseUrl: "https://api.example.test/v1",
          },
          model: { id: "gpt-5.4", effort: "high" },
        }),
      );
      try {
        const evs = await collectEvents(sHigh.runTurn("hi"));
        const u = evs.find((e) => e.type === "model_usage");
        assert.ok(u && u.type === "model_usage");
        assert.equal(u.usage.providerId, "prv_openai_1");
        assert.equal(u.usage.modelId, "gpt-5.4");
        assert.equal(u.usage.effort, "high");
        assert.equal(u.usage.costUsd, null, "unmetered hosted api_key must stay costUsd: null");
        assert.equal(capturedBodies[0]?.reasoning_effort, "high");
      } finally {
        await sHigh.close();
      }

      const sDef = await plugin.openSession(
        baseSpec({
          provider: {
            id: "prv_local_1",
            authKind: "local_http",
            apiShape: "openai_chat",
            baseUrl: "http://127.0.0.1:11434/v1",
          },
          model: { id: "qwen3-coder:30b", effort: "default" },
        }),
      );
      try {
        const evs = await collectEvents(sDef.runTurn("hi"));
        const u = evs.find((e) => e.type === "model_usage");
        assert.ok(u && u.type === "model_usage");
        assert.equal(u.usage.providerId, "prv_local_1");
        assert.equal(u.usage.modelId, "qwen3-coder:30b");
        assert.equal(u.usage.effort, "default");
        assert.equal(u.usage.costUsd, 0, "local_http without reported cost sets costUsd: 0");
        assert.equal(capturedBodies[1]?.reasoning_effort, undefined);
      } finally {
        await sDef.close();
      }

      // Provider-reported cost on SSE usage is forwarded onto ModelCallTelemetry.costUsd verbatim
      const meteredPlugin = makePlugin({
        async fetch() {
          return sseResponse(
            textChunks("metered", {
              usage: { prompt_tokens: 500, completion_tokens: 120, cost: 0.0175 },
            }),
          );
        },
      });
      const sMetered = await meteredPlugin.openSession(
        baseSpec({
          provider: {
            id: "prv_openrouter",
            authKind: "api_key",
            apiShape: "openai_chat",
            baseUrl: "https://openrouter.ai/api/v1",
          },
          model: { id: "anthropic/claude-sonnet-4-5" },
        }),
      );
      try {
        const evs = await collectEvents(sMetered.runTurn("hi metered"));
        const u = evs.find((e) => e.type === "model_usage");
        assert.ok(u && u.type === "model_usage");
        assert.equal(u.usage.costUsd, 0.0175);
      } finally {
        await sMetered.close();
      }
    });

    it("guards Vercel gatewayChatUrl against registry /v1 baseUrl while allowing canonical & loopback URLs", async () => {
      const seenUrls: string[] = [];
      const plugin = makePlugin({
        maxRetries: 0,
        async fetch(input) {
          seenUrls.push(String(input));
          return new Response(JSON.stringify({ error: { message: "mock_stop" } }), { status: 400 });
        },
      });

      // Registry's https://ai-gateway.vercel.sh/v1 must NOT trigger libfx gatewayChatUrl TypeError;
      // it falls back cleanly to libfx's canonical /v4/ai/language-model endpoint.
      const sReg = await plugin.openSession(
        baseSpec({
          provider: {
            id: "prv_vercel",
            authKind: "gateway",
            apiShape: "gateway",
            baseUrl: "https://ai-gateway.vercel.sh/v1",
          },
          model: { id: "anthropic/claude-sonnet-4-5" },
        }),
      );
      try {
        await collectEvents(sReg.runTurn("ping-reg"));
        assert.equal(seenUrls[0], "https://ai-gateway.vercel.sh/v4/ai/language-model");
      } finally {
        await sReg.close();
      }

      // Canonical /v4/ai/language-model is accepted directly
      const sV4 = await plugin.openSession(
        baseSpec({
          provider: {
            id: "prv_vercel_v4",
            authKind: "gateway",
            apiShape: "gateway",
            baseUrl: "https://ai-gateway.vercel.sh/v4/ai/language-model",
          },
          model: { id: "anthropic/claude-sonnet-4-5" },
        }),
      );
      try {
        await collectEvents(sV4.runTurn("ping-v4"));
        assert.equal(seenUrls[1], "https://ai-gateway.vercel.sh/v4/ai/language-model");
      } finally {
        await sV4.close();
      }

      // Explicit loopback HTTP with port is passed through as gatewayChatUrl
      const sLoop = await plugin.openSession(
        baseSpec({
          provider: {
            id: "prv_vercel_loop",
            authKind: "gateway",
            apiShape: "gateway",
            baseUrl: "http://127.0.0.1:4321/v4/ai/language-model",
          },
          model: { id: "anthropic/claude-sonnet-4-5" },
        }),
      );
      try {
        await collectEvents(sLoop.runTurn("ping-loop"));
        assert.equal(seenUrls[2], "http://127.0.0.1:4321/v4/ai/language-model");
      } finally {
        await sLoop.close();
      }
    });
  });
}

runHarnessConformanceSuite(
  `@thermite/harness-libfx (libfx@${LIBFX_PIN})`,
  createLibfxHarnessPlugin,
);
