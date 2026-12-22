import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessEvent, HarnessSessionSpec } from "@thermite/core/plugin";
import type { FxFetch } from "libfx";
import {
  createLibfxHarnessPlugin,
  createLlmCaptureFetch,
  createRetryFetch,
  createSseUsageFetch,
  type LlmCaptureMeta,
  type LlmExchangeRecord,
  SAFE_LLM_HEADER_ALLOWLIST,
  type ScannedSseUsage,
} from "../src/index.ts";

function sseStreamResponse(
  chunks: readonly { delayMs?: number; event?: string; data: unknown }[],
  opts?: {
    headers?: Record<string, string>;
    failAfterIndex?: number;
    error?: Error;
    doneMarker?: boolean;
  },
): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      for (let i = 0; i < chunks.length; i += 1) {
        const item = chunks[i];
        if (!item) continue;
        if (item.delayMs) await delay(item.delayMs);
        if (opts?.failAfterIndex !== undefined && i === opts.failAfterIndex) {
          ctrl.error(
            opts.error ??
              Object.assign(new TypeError("terminated"), {
                cause: Object.assign(new Error("socket closed"), { code: "UND_ERR_SOCKET" }),
              }),
          );
          return;
        }
        const evLine = item.event ? `event: ${item.event}\n` : "";
        ctrl.enqueue(enc.encode(`${evLine}data: ${JSON.stringify(item.data)}\n\n`));
      }
      if (opts?.doneMarker !== false) {
        ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
      }
      ctrl.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", ...(opts?.headers ?? {}) },
  });
}

function baseMeta(overrides: Partial<LlmCaptureMeta> = {}): LlmCaptureMeta {
  return {
    runId: "run-llm-cap-1",
    campaignId: "cmp-llm-cap-1",
    attemptId: "att-1",
    laneId: "lane-0",
    role: "worker",
    sessionId: "sess-cap-1",
    turnId: "turn-1",
    providerId: "prov-openai",
    modelId: "gpt-5-mini",
    apiShape: "openai_chat",
    purpose: "agent",
    defaultCostUsd: null,
    ...overrides,
  };
}

function baseSpec(overrides: Partial<HarnessSessionSpec> = {}): HarnessSessionSpec {
  return {
    sessionId: "sess-harness-cap",
    role: "worker",
    laneId: "lane-0",
    attemptId: "att-42",
    model: { id: "mock-model" },
    provider: {
      id: "mock-openai",
      authKind: "api_key",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1/mock-v1",
    },
    credentials: async () => ({ apiKey: ["test", "api", "key", "value123"].join("_") }),
    instructions: "You are a concise research worker.",
    tools: [],
    ...overrides,
  };
}

async function collectEvents(iter: AsyncIterable<HarnessEvent>): Promise<HarnessEvent[]> {
  const out: HarnessEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

describe("createLlmCaptureFetch & harness-libfx LLM exchange capture", () => {
  it("streams OpenAI Chat SSE with zero-latency pass-through, accurate TTFT, reasoning, split tool_calls, and usage/cache/cost", async () => {
    const captured: LlmExchangeRecord[] = [];
    let clockMs = 1_700_000_000_000;

    const inner: FxFetch = async () => {
      clockMs += 5; // response headers ready at +5ms
      const enc = new TextEncoder();
      const frames: Array<{ advanceMs: number; payload: string }> = [
        {
          // 1. Role-only stub chunk must NOT prematurely trigger ttftMs.
          advanceMs: 0,
          payload: `data: ${JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
          })}\n\n`,
        },
        {
          // 2. First reasoning chunk arrives at +35ms -> ttftMs = 35
          advanceMs: 30,
          payload: `data: ${JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: { reasoning_content: "checking kernel " },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        },
        {
          // 3. Content + first part of tool_calls
          advanceMs: 15,
          payload: `data: ${JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: {
                  content: "Running ",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: { name: "edit_file", arguments: '{"path":' },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        },
        {
          advanceMs: 20,
          payload: `data: ${JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: {
                  content: "edit.",
                  tool_calls: [{ index: 0, function: { arguments: '"kernel.cu"}' } }],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        },
        {
          // 4. Finish + usage at +100ms -> durationMs = 100
          advanceMs: 30,
          payload:
            `data: ${JSON.stringify({
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            })}\n\n` +
            `data: ${JSON.stringify({
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              choices: [],
              usage: {
                prompt_tokens: 1200,
                completion_tokens: 180,
                prompt_tokens_details: { cached_tokens: 900, cache_write_tokens: 100 },
                completion_tokens_details: { reasoning_tokens: 45 },
                cost: 0.0042,
              },
            })}\n\n` +
            "data: [DONE]\n\n",
        },
      ];
      const stream = new ReadableStream<Uint8Array>({
        async start(ctrl) {
          for (const frame of frames) {
            if (frame.advanceMs > 0) {
              await delay(5);
              clockMs += frame.advanceMs;
            }
            ctrl.enqueue(enc.encode(frame.payload));
          }
          await delay(5);
          ctrl.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "x-request-id": "req_openai_01",
        },
      });
    };

    const cap = createLlmCaptureFetch(inner, {
      onExchange: (ex) => {
        captured.push(ex);
      },
      meta: baseMeta(),
      now: () => clockMs,
    });

    const reqBody = JSON.stringify({
      model: "gpt-5-mini",
      temperature: 0.2,
      stream: true,
      messages: [
        { role: "system", content: "You optimize kernels." },
        { role: "user", content: "Optimize matmul." },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "edit_file",
            description: "Edit a file",
            parameters: { type: "object" },
          },
        },
      ],
    });

    const res = await cap("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: reqBody,
    });

    // Verify pass-through reader receives chunks incrementally before stream ends.
    assert.ok(res.body);
    const reader = res.body.getReader();
    const firstRead = await reader.read();
    assert.equal(firstRead.done, false);
    assert.equal(captured.length, 0, "record must emit on stream end, not block first chunk");
    while (!(await reader.read()).done) {
      // drain remaining chunks
    }

    assert.equal(captured.length, 1);
    const ex = captured[0];
    assert.ok(ex);
    assert.match(ex.requestId, /^llm_/);
    assert.equal(ex.runId, "run-llm-cap-1");
    assert.equal(ex.campaignId, "cmp-llm-cap-1");
    assert.equal(ex.attemptId, "att-1");
    assert.equal(ex.laneId, "lane-0");
    assert.equal(ex.role, "worker");
    assert.equal(ex.sessionId, "sess-cap-1");
    assert.equal(ex.turnId, "turn-1");
    assert.equal(ex.providerId, "prov-openai");
    assert.equal(ex.modelId, "gpt-5-mini");
    assert.equal(ex.apiShape, "openai_chat");
    assert.equal(ex.purpose, "agent");
    assert.equal(ex.retryAttempt, 0);
    assert.equal(ex.httpStatus, 200);
    assert.equal(ex.startedAtMs, 1_700_000_000_000);
    assert.equal(ex.ttftMs, 35);
    assert.equal(ex.durationMs, 100);
    assert.equal(ex.tokensIn, 1200);
    assert.equal(ex.tokensOut, 180);
    assert.equal(ex.cacheReadTokens, 900);
    assert.equal(ex.cacheWriteTokens, 100);
    assert.equal(ex.reasoningTokens, 45);
    assert.equal(ex.costUsd, 0.0042);
    assert.equal(ex.stopReason, "tool_calls");
    assert.equal(ex.errorMessage, null);
    assert.deepEqual(ex.safeHeaders, { "x-request-id": "req_openai_01" });
    assert.deepEqual(ex.requestBody, {
      system: "You optimize kernels.",
      messages: [{ role: "user", content: "Optimize matmul." }],
      tools: [
        {
          type: "function",
          function: {
            name: "edit_file",
            description: "Edit a file",
            parameters: { type: "object" },
          },
        },
      ],
      params: { model: "gpt-5-mini", temperature: 0.2, stream: true },
    });
    assert.deepEqual(ex.responseBody, {
      text: "Running edit.",
      reasoning: "checking kernel ",
      toolCalls: [{ id: "call_1", name: "edit_file", arguments: '{"path":"kernel.cu"}' }],
    });
  });

  it("reassembles OpenAI Responses API SSE (reasoning, output text, function_call, usage)", async () => {
    const captured: LlmExchangeRecord[] = [];
    const inner: FxFetch = async () =>
      sseStreamResponse(
        [
          {
            data: {
              type: "response.reasoning_summary_text.delta",
              delta: "Plan step 1. ",
            },
          },
          {
            delayMs: 15,
            data: {
              type: "response.output_text.delta",
              delta: "Patched loop.",
            },
          },
          {
            data: {
              type: "response.output_item.added",
              output_index: 1,
              item: { type: "function_call", id: "fc_1", call_id: "call_resp_1", name: "run_cmd" },
            },
          },
          {
            data: {
              type: "response.function_call_arguments.delta",
              output_index: 1,
              delta: '{"cmd":"make"}',
            },
          },
          {
            data: {
              type: "response.completed",
              response: {
                status: "completed",
                usage: {
                  input_tokens: 500,
                  output_tokens: 80,
                  input_tokens_details: { cached_tokens: 250 },
                  output_tokens_details: { reasoning_tokens: 30 },
                },
              },
            },
          },
        ],
        { doneMarker: false },
      );

    const cap = createLlmCaptureFetch(inner, {
      onExchange: (ex) => {
        captured.push(ex);
      },
      meta: baseMeta({ apiShape: "openai_responses", modelId: "gpt-5-codex" }),
    });

    const res = await cap("https://api.openai.com/v1/responses", {
      method: "POST",
      body: JSON.stringify({
        model: "gpt-5-codex",
        instructions: "System rules",
        input: [{ role: "user", content: "Fix build" }],
        reasoning: { effort: "high" },
      }),
    });
    await res.text();

    assert.equal(captured.length, 1);
    const ex = captured[0];
    assert.ok(ex);
    assert.equal(ex.apiShape, "openai_responses");
    assert.equal(ex.tokensIn, 500);
    assert.equal(ex.tokensOut, 80);
    assert.equal(ex.cacheReadTokens, 250);
    assert.equal(ex.reasoningTokens, 30);
    assert.equal(ex.stopReason, "tool_calls");
    assert.ok(ex.ttftMs !== null && ex.ttftMs >= 0);
    assert.ok(ex.durationMs >= (ex.ttftMs ?? 0));
    assert.equal(ex.requestBody?.system, "System rules");
    assert.deepEqual(ex.responseBody, {
      text: "Patched loop.",
      reasoning: "Plan step 1. ",
      toolCalls: [{ id: "call_resp_1", name: "run_cmd", arguments: '{"cmd":"make"}' }],
    });
  });

  it("captures Anthropic-translated SSE end-to-end via createLibfxHarnessPlugin with cache tokens and anthropic-request-id", async () => {
    const captured: LlmExchangeRecord[] = [];
    const anthKey = ["anth", "secret", "test", "9876543210"].join("_");
    const plugin = createLibfxHarnessPlugin({
      runId: "run-anth-1",
      campaignId: "cmp-anth-1",
      onLlmExchange: (ex) => {
        captured.push(ex);
      },
      fetch: async () =>
        sseStreamResponse(
          [
            {
              event: "message_start",
              data: {
                type: "message_start",
                message: {
                  id: "msg_anth_1",
                  model: "claude-sonnet-4",
                  usage: {
                    input_tokens: 300,
                    output_tokens: 1,
                    cache_read_input_tokens: 1200,
                    cache_creation_input_tokens: 400,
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
                delta: { type: "thinking_delta", thinking: "pondering..." },
              },
            },
            {
              event: "content_block_stop",
              data: { type: "content_block_stop", index: 0 },
            },
            {
              event: "content_block_start",
              data: {
                type: "content_block_start",
                index: 1,
                content_block: { type: "text", text: "" },
              },
            },
            {
              event: "content_block_delta",
              data: {
                type: "content_block_delta",
                index: 1,
                delta: { type: "text_delta", text: "Done optimizing." },
              },
            },
            {
              event: "content_block_stop",
              data: { type: "content_block_stop", index: 1 },
            },
            {
              event: "message_delta",
              data: {
                type: "message_delta",
                delta: { stop_reason: "end_turn" },
                usage: { output_tokens: 42 },
              },
            },
            {
              event: "message_stop",
              data: { type: "message_stop" },
            },
          ],
          {
            doneMarker: false,
            headers: { "anthropic-request-id": "req_anth_xyz" },
          },
        ),
    });

    const session = await plugin.openSession(
      baseSpec({
        sessionId: "sess-anth-1",
        model: { id: "claude-sonnet-4", effort: "low" },
        provider: {
          id: "prov-anthropic",
          authKind: "api_key",
          apiShape: "anthropic_messages",
          baseUrl: "https://api.anthropic.com/v1",
        },
        credentials: async () => ({ apiKey: anthKey }),
      }),
    );
    try {
      const events = await collectEvents(
        session.runTurn("Optimize now", { turnId: "turn-anth-1" }),
      );
      assert.ok(events.some((e) => e.type === "turn_end" && e.stopReason === "end_turn"));
    } finally {
      await session.close();
    }

    assert.equal(captured.length, 1);
    const ex = captured[0];
    assert.ok(ex);
    assert.equal(ex.runId, "run-anth-1");
    assert.equal(ex.campaignId, "cmp-anth-1");
    assert.equal(ex.attemptId, "att-42");
    assert.equal(ex.laneId, "lane-0");
    assert.equal(ex.turnId, "turn-anth-1");
    assert.equal(ex.apiShape, "anthropic_messages");
    assert.equal(ex.modelId, "claude-sonnet-4");
    assert.equal(ex.httpStatus, 200);
    assert.equal(ex.tokensIn, 1900); // 300 + 1200 + 400
    assert.equal(ex.tokensOut, 42);
    assert.equal(ex.cacheReadTokens, 1200);
    assert.equal(ex.cacheWriteTokens, 400);
    assert.equal(ex.stopReason, "stop");
    assert.deepEqual(ex.safeHeaders, { "anthropic-request-id": "req_anth_xyz" });
    assert.equal(ex.responseBody?.text, "Done optimizing.");
    assert.equal(ex.responseBody?.reasoning, "pondering...");
    assert.equal(JSON.stringify(ex).includes(anthKey), false);
  });

  it("preserves 429 and 503 retry error bodies via res.clone() before createRetryFetch cancels them, tracks retryAttempt 0/1/2, and bounds error snippets to 16 KiB", async () => {
    const captured: LlmExchangeRecord[] = [];
    let callNum = 0;
    const hugeErr = `upstream overload: ${"E".repeat(24 * 1024)}`;

    const inner: FxFetch = async () => {
      callNum += 1;
      if (callNum === 1) {
        return new Response(JSON.stringify({ error: { message: "Rate limit exceeded for org" } }), {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": "0",
            "x-request-id": "req-429-0",
          },
        });
      }
      if (callNum === 2) {
        return new Response(hugeErr, {
          status: 503,
          headers: { "content-type": "text/plain" },
        });
      }
      return sseStreamResponse([
        {
          data: {
            id: "chatcmpl-ok",
            object: "chat.completion.chunk",
            choices: [
              { index: 0, delta: { role: "assistant", content: "recovered" }, finish_reason: null },
            ],
          },
        },
        {
          data: {
            id: "chatcmpl-ok",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          },
        },
        {
          data: {
            id: "chatcmpl-ok",
            object: "chat.completion.chunk",
            choices: [],
            usage: { prompt_tokens: 50, completion_tokens: 5 },
          },
        },
      ]);
    };

    const cap = createLlmCaptureFetch(inner, {
      onExchange: (ex) => {
        captured.push(ex);
      },
      meta: baseMeta(),
    });
    const retried = createRetryFetch(cap, {
      maxRetries: 3,
      baseDelayMs: 1,
      maxDelayMs: 5,
      jitterRatio: 0,
    });

    const res = await retried("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5-mini", messages: [{ role: "user", content: "hi" }] }),
    });
    await res.text();

    assert.equal(captured.length, 3);
    assert.deepEqual(
      captured.map((c) => ({ retryAttempt: c.retryAttempt, httpStatus: c.httpStatus })),
      [
        { retryAttempt: 0, httpStatus: 429 },
        { retryAttempt: 1, httpStatus: 503 },
        { retryAttempt: 2, httpStatus: 200 },
      ],
    );

    // 429 error body was preserved via res.clone() BEFORE createRetryFetch cancelled res.body.
    assert.equal(captured[0]?.ttftMs, null);
    assert.equal(captured[0]?.stopReason, "error");
    assert.ok(captured[0]?.errorMessage?.includes("Rate limit exceeded for org"));
    assert.ok(
      String(captured[0]?.responseBody?.error ?? "").includes("Rate limit exceeded for org"),
    );
    assert.deepEqual(captured[0]?.safeHeaders, {
      "x-request-id": "req-429-0",
      "retry-after": "0",
    });

    // 503 oversized error body is bounded to <= 16 KiB.
    assert.equal(captured[1]?.ttftMs, null);
    assert.ok(captured[1]?.errorMessage?.includes("upstream overload"));
    const snippetBytes = Buffer.byteLength(String(captured[1]?.responseBody?.error ?? ""), "utf8");
    assert.ok(
      snippetBytes > 0 && snippetBytes <= 16 * 1024,
      `expected <= 16 KiB, got ${snippetBytes}`,
    );

    // Final 200 attempt captured cleanly.
    assert.equal(captured[2]?.responseBody?.text, "recovered");
    assert.equal(captured[2]?.tokensIn, 50);
    assert.equal(captured[2]?.tokensOut, 5);

    // Next fresh request on same wrapper resets retryAttempt back to 0.
    const res2 = await retried("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gpt-5-mini",
        messages: [{ role: "user", content: "second" }],
      }),
    });
    await res2.text();
    assert.equal(captured.length, 4);
    assert.equal(captured[3]?.retryAttempt, 0);

    // End-to-end proof via createLibfxHarnessPlugin that createLlmCaptureFetch sits INSIDE createRetryFetch.
    const harnessCaptured: LlmExchangeRecord[] = [];
    let harnessCalls = 0;
    const retryPlugin = createLibfxHarnessPlugin({
      runId: "run-harness-retry",
      maxRetries: 2,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 5,
      retryJitterRatio: 0,
      onLlmExchange: (ex) => {
        harnessCaptured.push(ex);
      },
      fetch: async () => {
        harnessCalls += 1;
        if (harnessCalls === 1) {
          return new Response(JSON.stringify({ error: { message: "quota burst 429" } }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "0" },
          });
        }
        return sseStreamResponse([
          {
            data: {
              id: "c-hretry",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "retried ok" },
                  finish_reason: null,
                },
              ],
            },
          },
          {
            data: {
              id: "c-hretry",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            },
          },
        ]);
      },
    });
    const retrySess = await retryPlugin.openSession(baseSpec({ sessionId: "sess-hretry" }));
    try {
      const evs = await collectEvents(retrySess.runTurn("retry me", { turnId: "turn-hretry" }));
      assert.ok(evs.some((e) => e.type === "turn_end" && e.stopReason === "end_turn"));
    } finally {
      await retrySess.close();
    }
    assert.equal(harnessCaptured.length, 2);
    assert.equal(harnessCaptured[0]?.retryAttempt, 0);
    assert.equal(harnessCaptured[0]?.httpStatus, 429);
    assert.ok(harnessCaptured[0]?.errorMessage?.includes("quota burst 429"));
    assert.equal(harnessCaptured[1]?.retryAttempt, 1);
    assert.equal(harnessCaptured[1]?.httpStatus, 200);
    assert.equal(harnessCaptured[1]?.responseBody?.text, "retried ok");
  });

  it("captures non-SSE JSON responses intact for both OpenAI Chat and Anthropic JSON shapes", async () => {
    const captured: LlmExchangeRecord[] = [];
    let mode: "openai" | "anthropic" = "openai";

    const inner: FxFetch = async () => {
      if (mode === "openai") {
        return new Response(
          JSON.stringify({
            id: "chatcmpl-json-1",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: "Non-streamed answer",
                  tool_calls: [
                    { id: "tc_1", type: "function", function: { name: "ping", arguments: "{}" } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 77, completion_tokens: 13 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          id: "msg_json_1",
          content: [
            { type: "thinking", thinking: "quiet thought" },
            { type: "text", text: "Anthropic JSON reply" },
          ],
          stop_reason: "end_turn",
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            cache_read_input_tokens: 50,
            cache_creation_input_tokens: 10,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const cap = createLlmCaptureFetch(inner, {
      onExchange: (ex) => {
        captured.push(ex);
      },
      meta: baseMeta(),
    });

    const r1 = await cap("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5-mini", messages: [{ role: "user", content: "json?" }] }),
    });
    const j1 = (await r1.json()) as { id: string };
    assert.equal(j1.id, "chatcmpl-json-1");

    mode = "anthropic";
    const r2 = await cap("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: JSON.stringify({
        model: "claude-sonnet-4",
        system: "Be brief",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const j2 = (await r2.json()) as { id: string };
    assert.equal(j2.id, "msg_json_1");

    assert.equal(captured.length, 2);
    assert.equal(captured[0]?.httpStatus, 200);
    assert.equal(captured[0]?.tokensIn, 77);
    assert.equal(captured[0]?.tokensOut, 13);
    assert.equal(captured[0]?.stopReason, "tool_calls");
    assert.deepEqual(captured[0]?.responseBody, {
      text: "Non-streamed answer",
      toolCalls: [{ id: "tc_1", name: "ping", arguments: "{}" }],
    });

    assert.equal(captured[1]?.httpStatus, 200);
    assert.equal(captured[1]?.tokensIn, 160); // 100 + 50 + 10
    assert.equal(captured[1]?.tokensOut, 20);
    assert.equal(captured[1]?.cacheReadTokens, 50);
    assert.equal(captured[1]?.cacheWriteTokens, 10);
    assert.equal(captured[1]?.stopReason, "end_turn");
    assert.deepEqual(captured[1]?.responseBody, {
      text: "Anthropic JSON reply",
      reasoning: "quiet thought",
    });
  });

  it("captures network errors, aborts (httpStatus: null), and mid-stream SSE errors without altering thrown errors", async () => {
    const captured: LlmExchangeRecord[] = [];
    const netErr = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    const capNet = createLlmCaptureFetch(
      async () => {
        throw netErr;
      },
      {
        onExchange: (ex) => {
          captured.push(ex);
        },
        meta: baseMeta(),
      },
    );

    await assert.rejects(
      () => capNet("https://api.openai.com/v1/chat/completions", { method: "POST", body: "{}" }),
      (e) => e === netErr,
    );

    const ac = new AbortController();
    ac.abort(new DOMException("User cancelled", "AbortError"));
    const abortErr = new DOMException("The operation was aborted", "AbortError");
    const capAbort = createLlmCaptureFetch(
      async () => {
        throw abortErr;
      },
      {
        onExchange: (ex) => {
          captured.push(ex);
        },
        meta: baseMeta(),
      },
    );
    await assert.rejects(
      () =>
        capAbort("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          signal: ac.signal,
          body: "{}",
        }),
      (e) => e === abortErr,
    );

    // Mid-stream SSE failure captures partial text and propagates the exact stream error downstream.
    const streamBoom = Object.assign(new TypeError("terminated"), {
      cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
    });
    const capMid = createLlmCaptureFetch(
      async () =>
        sseStreamResponse(
          [
            {
              data: {
                id: "c1",
                choices: [
                  {
                    index: 0,
                    delta: { role: "assistant", content: "partial " },
                    finish_reason: null,
                  },
                ],
              },
            },
            { delayMs: 10, data: { unused: true } },
          ],
          { failAfterIndex: 1, error: streamBoom },
        ),
      {
        onExchange: (ex) => {
          captured.push(ex);
        },
        meta: baseMeta(),
      },
    );
    const midRes = await capMid("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      body: "{}",
    });
    await assert.rejects(
      () => midRes.text(),
      (e) => e === streamBoom,
    );

    assert.equal(captured.length, 3);
    assert.equal(captured[0]?.httpStatus, null);
    assert.equal(captured[0]?.ttftMs, null);
    assert.equal(captured[0]?.stopReason, "error");
    assert.ok(captured[0]?.errorMessage?.includes("ECONNRESET"));

    assert.equal(captured[1]?.httpStatus, null);
    assert.equal(captured[1]?.ttftMs, null);
    assert.equal(captured[1]?.stopReason, "aborted");

    assert.equal(captured[2]?.httpStatus, 200);
    assert.equal(captured[2]?.stopReason, "error");
    assert.equal(captured[2]?.responseBody?.text, "partial ");
    assert.ok(captured[2]?.errorMessage?.includes("UND_ERR_SOCKET"));
  });

  it("NEVER leaks authorization, API keys, cookies, or custom provider auth headers (strict allowlist only)", async () => {
    const captured: LlmExchangeRecord[] = [];
    const secrets = {
      bearer: ["tok", "bearer", "secret", "alpha123456"].join("_"),
      proxy: ["tok", "proxy", "secret", "beta123456"].join("_"),
      xApiKey: ["tok", "xapikey", "secret", "gamma123456"].join("_"),
      apiKey: ["tok", "apikey", "secret", "delta123456"].join("_"),
      googKey: ["tok", "goog", "secret", "epsilon123456"].join("_"),
      cookie: ["sess", "cookie", "secret", "zeta123456"].join("_"),
      setCookie: ["set", "cookie", "secret", "eta123456"].join("_"),
      xAuth: ["tok", "xauth", "secret", "theta123456"].join("_"),
      customHdr: ["tok", "custom", "secret", "iota123456"].join("_"),
    };

    const inner: FxFetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            message: `upstream rejected Bearer ${secrets.bearer} x-api-key=${secrets.xApiKey}`,
          },
        }),
        {
          status: 401,
          headers: {
            "content-type": "application/json",
            "set-cookie": `sid=${secrets.setCookie}; HttpOnly`,
            "x-auth-token": secrets.xAuth,
            "www-authenticate": `Bearer realm="${secrets.bearer}"`,
            "x-request-id": "safe-req-id-1",
            "anthropic-request-id": "safe-anth-id-2",
            "retry-after": "12",
          },
        },
      );

    const cap = createLlmCaptureFetch(inner, {
      onExchange: (ex) => {
        captured.push(ex);
      },
      meta: baseMeta(),
    });

    const res = await cap("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${secrets.bearer}`,
        "proxy-authorization": `Basic ${secrets.proxy}`,
        "x-api-key": secrets.xApiKey,
        "api-key": secrets.apiKey,
        "x-goog-api-key": secrets.googKey,
        cookie: `session=${secrets.cookie}`,
        "x-auth-token": secrets.xAuth,
        "x-provider-custom-auth": secrets.customHdr,
      },
      body: JSON.stringify({
        model: "gpt-5-mini",
        api_key: secrets.apiKey,
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    await res.text();

    assert.equal(captured.length, 1);
    const ex = captured[0];
    assert.ok(ex);
    const serialized = JSON.stringify(ex);
    for (const [label, val] of Object.entries(secrets)) {
      assert.equal(
        serialized.includes(val),
        false,
        `secret ${label} leaked into LlmExchangeRecord`,
      );
    }
    assert.deepEqual(
      Object.keys(ex.safeHeaders ?? {}).sort(),
      [...SAFE_LLM_HEADER_ALLOWLIST].sort(),
    );
    assert.deepEqual(ex.safeHeaders, {
      "x-request-id": "safe-req-id-1",
      "anthropic-request-id": "safe-anth-id-2",
      "retry-after": "12",
    });
  });

  it("captures Teacher bootstrap LLM exchanges via createLibfxHarnessPlugin even when onLiveEvent is omitted (forwardLiveEvents = false)", async () => {
    const captured: LlmExchangeRecord[] = [];
    const customProvSecret = ["custom", "prov", "hdr", "secret999"].join("_");
    const plugin = createLibfxHarnessPlugin({
      runId: "run-bootstrap-77",
      campaignId: "cmp-bootstrap-77",
      // Deliberately omit onLiveEvent (mirrors makeHarness(runId, false) for Teacher bootstrap).
      onLlmExchange: (ex) => {
        captured.push(ex);
      },
      fetch: async () =>
        sseStreamResponse([
          {
            data: {
              id: "chatcmpl-boot",
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "Bootstrap yaml synthesized." },
                  finish_reason: null,
                },
              ],
            },
          },
          {
            data: {
              id: "chatcmpl-boot",
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            },
          },
          {
            data: {
              id: "chatcmpl-boot",
              object: "chat.completion.chunk",
              choices: [],
              usage: { prompt_tokens: 210, completion_tokens: 34 },
            },
          },
        ]),
    });

    const session = await plugin.openSession(
      baseSpec({
        sessionId: "boot-run-bootstrap-77-1",
        role: "advisor",
        laneId: "bootstrap",
        attemptId: undefined,
        provider: {
          id: "local-ollama",
          authKind: "local_http",
          apiShape: "openai_chat",
          baseUrl: "http://127.0.0.1:11434/v1",
          headers: { "x-internal-gateway-secret": customProvSecret },
        },
      }),
    );
    try {
      const events = await collectEvents(
        session.runTurn("Inspect repository and draft campaign", { turnId: "boot-turn-1" }),
      );
      assert.ok(events.some((e) => e.type === "turn_end" && e.stopReason === "end_turn"));
    } finally {
      await session.close();
    }

    assert.equal(captured.length, 1);
    const ex = captured[0];
    assert.ok(ex);
    assert.equal(ex.runId, "run-bootstrap-77");
    assert.equal(ex.campaignId, "cmp-bootstrap-77");
    assert.equal(ex.role, "advisor");
    assert.equal(ex.laneId, "bootstrap");
    assert.equal(ex.sessionId, "boot-run-bootstrap-77-1");
    assert.equal(ex.turnId, "boot-turn-1");
    assert.equal(ex.purpose, "agent");
    assert.equal(ex.costUsd, 0); // local_http default cost
    assert.equal(ex.tokensIn, 210);
    assert.equal(ex.tokensOut, 34);
    assert.equal(ex.responseBody?.text, "Bootstrap yaml synthesized.");
    assert.equal(JSON.stringify(ex).includes(customProvSecret), false);
  });

  it("bounds raw in-memory SSE capture accumulation cleanly and isolates synchronous/async onLlmExchange failures", async () => {
    const captured: LlmExchangeRecord[] = [];
    const bigChunk = "A".repeat(1024);

    const inner: FxFetch = async () =>
      sseStreamResponse([
        {
          data: {
            id: "c-big",
            choices: [
              { index: 0, delta: { role: "assistant", content: bigChunk }, finish_reason: null },
            ],
          },
        },
        {
          data: {
            id: "c-big",
            choices: [{ index: 0, delta: { content: bigChunk }, finish_reason: null }],
          },
        },
        {
          data: {
            id: "c-big",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          },
        },
        {
          data: {
            id: "c-big",
            choices: [],
            usage: { prompt_tokens: 100, completion_tokens: 512 },
          },
        },
      ]);

    const cap = createLlmCaptureFetch(inner, {
      onExchange: (ex) => {
        captured.push(ex);
      },
      meta: baseMeta(),
      maxCaptureBytes: 512,
    });
    const res = await cap("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5-mini", messages: [{ role: "user", content: "big" }] }),
    });
    const fullSseText = await res.text();
    // Downstream still receives the FULL unclipped SSE payload.
    assert.ok(fullSseText.includes(bigChunk));
    assert.equal(captured.length, 1);
    assert.equal(Buffer.byteLength(String(captured[0]?.responseBody?.text ?? ""), "utf8"), 512);
    assert.equal(captured[0]?.responseBody?.captureTruncated, true);
    // Final usage and stopReason are STILL captured even after text buffer hit its bound!
    assert.equal(captured[0]?.tokensIn, 100);
    assert.equal(captured[0]?.tokensOut, 512);
    assert.equal(captured[0]?.stopReason, "stop");

    // Synchronous throw and async rejection inside onLlmExchange must NEVER break the LLM turn.
    for (const mode of ["sync_throw", "async_reject"] as const) {
      const plugin = createLibfxHarnessPlugin({
        runId: `run-cb-fail-${mode}`,
        onLlmExchange: () => {
          if (mode === "sync_throw") throw new Error("sync sink boom");
          return Promise.reject(new Error("async sink boom"));
        },
        fetch: async () =>
          sseStreamResponse([
            {
              data: {
                id: "c-resilient",
                choices: [
                  {
                    index: 0,
                    delta: { role: "assistant", content: "still works" },
                    finish_reason: null,
                  },
                ],
              },
            },
            {
              data: {
                id: "c-resilient",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              },
            },
          ]),
      });
      const session = await plugin.openSession(baseSpec({ sessionId: `sess-fail-${mode}` }));
      try {
        const events = await collectEvents(session.runTurn("test resilience"));
        const text = events
          .filter((e) => e.type === "text_delta")
          .map((e) => e.delta)
          .join("");
        assert.equal(text, "still works");
        assert.ok(events.some((e) => e.type === "turn_end" && e.stopReason === "end_turn"));
      } finally {
        await session.close();
      }
    }
  });
});

describe("Track 1 F6(b): Responses API sse-usage, closed-controller guards & model.end usage backfill", () => {
  it("extracts usage from OpenAI Responses API p.response.usage in createSseUsageFetch", async () => {
    const seen: ScannedSseUsage[] = [];
    const inner: FxFetch = async () =>
      sseStreamResponse(
        [
          { data: { type: "response.output_text.delta", delta: "hello" } },
          {
            data: {
              type: "response.completed",
              response: {
                status: "completed",
                usage: {
                  input_tokens: 640,
                  output_tokens: 92,
                  input_tokens_details: { cached_tokens: 320 },
                  output_tokens_details: { reasoning_tokens: 18 },
                },
              },
            },
          },
        ],
        { doneMarker: false },
      );

    const wrapped = createSseUsageFetch(inner, (u) => seen.push(u));
    const res = await wrapped("https://chatgpt.com/backend-api/codex/responses", {
      method: "POST",
      body: "{}",
    });
    await res.text();

    assert.ok(seen.length >= 1, "createSseUsageFetch must emit usage from p.response.usage");
    const last = seen.at(-1);
    assert.equal(last?.tokensIn, 640);
    assert.equal(last?.tokensOut, 92);
    assert.equal(last?.cachedIn, 320);
    assert.equal(last?.reasoning, 18);
  });

  it("guards closed-controller enqueue against ERR_INVALID_STATE in sse-usage, llm-capture, and harness runTurn", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => {
      unhandled.push(err);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      // Upstream pushes chunks even after consumer cancels mid-stream.
      const makePushySse = (): Response => {
        const enc = new TextEncoder();
        let timer: ReturnType<typeof setInterval> | null = null;
        let n = 0;
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(
              enc.encode(
                `data: ${JSON.stringify({
                  id: "c-close",
                  choices: [
                    { index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null },
                  ],
                })}\n\n`,
              ),
            );
            timer = setInterval(() => {
              n += 1;
              try {
                ctrl.enqueue(
                  enc.encode(
                    `data: ${JSON.stringify({
                      id: "c-close",
                      choices: [{ index: 0, delta: { content: ` ${n}` }, finish_reason: null }],
                    })}\n\n`,
                  ),
                );
              } catch {
                if (timer) clearInterval(timer);
              }
              if (n >= 4) {
                if (timer) clearInterval(timer);
                try {
                  ctrl.close();
                } catch {
                  // Already cancelled/closed.
                }
              }
            }, 5);
          },
          cancel() {
            if (timer) clearInterval(timer);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      const captured: LlmExchangeRecord[] = [];
      const cap = createLlmCaptureFetch(async () => makePushySse(), {
        onExchange: (ex) => {
          captured.push(ex);
        },
        meta: baseMeta(),
      });
      const sse = createSseUsageFetch(cap, () => {});
      const res = await sse("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        body: "{}",
      });
      const reader = res.body?.getReader();
      assert.ok(reader);
      const first = await reader.read();
      assert.equal(first.done, false);
      await reader.cancel("done early");
      await delay(40);

      // Harness runTurn early cancel must also never throw ERR_INVALID_STATE
      const plugin = createLibfxHarnessPlugin({
        runId: "run-close-guard",
        onLlmExchange: (ex) => {
          captured.push(ex);
        },
        fetch: async () => makePushySse(),
      });
      const session = await plugin.openSession(baseSpec({ sessionId: "sess-close-guard" }));
      try {
        const stream = session.runTurn("start streaming") as ReadableStream<HarnessEvent>;
        const turnReader = stream.getReader();
        await turnReader.read();
        await turnReader.cancel("stop turn");
        await delay(40);
      } finally {
        await session.close();
      }

      assert.equal(
        unhandled.length,
        0,
        `expected 0 unhandled rejections, got: ${unhandled.map(String).join("; ")}`,
      );
      assert.ok(captured.length >= 1, "capture callback should still finalize cleanly on cancel");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("backfills null capture usage on onLlmExchange from model.end native usage (e.g. apiShape='plan')", async () => {
    const captured: LlmExchangeRecord[] = [];
    // Construct a minimal unsigned test JWT payload containing chatgpt_account_id so libfx codex accepts it.
    const jwtHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString(
      "base64url",
    );
    const jwtBody = Buffer.from(
      JSON.stringify({
        exp: Math.floor(Date.now() / 1000) + 3600,
        "https://api.openai.com/auth": { chatgpt_account_id: "acct_test_plan_1" },
      }),
    ).toString("base64url");
    const fakePlanToken = `${jwtHeader}.${jwtBody}.sig`;

    const plugin = createLibfxHarnessPlugin({
      runId: "run-plan-backfill",
      onLlmExchange: (ex) => {
        captured.push(ex);
      },
      // Serve valid Codex Responses SSE with content-type: text/plain so llm-capture's non-SSE parser
      // sees usage=null (0/0 tokens), while libfx parses the Responses SSE stream and reports real usage in model.end.
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/models")) {
          return new Response(JSON.stringify({ models: [{ slug: "gpt-5.4" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const sseText = [
          `data: ${JSON.stringify({
            type: "response.output_text.delta",
            delta: "Plan response.",
          })}`,
          `data: ${JSON.stringify({
            type: "response.completed",
            response: {
              id: "resp_plan_1",
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "Plan response." }],
                },
              ],
              usage: {
                input_tokens: 777,
                output_tokens: 123,
                input_tokens_details: { cached_tokens: 200 },
                output_tokens_details: { reasoning_tokens: 21 },
              },
            },
          })}`,
          "",
        ].join("\n\n");
        return new Response(sseText, {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      },
    });

    const session = await plugin.openSession(
      baseSpec({
        sessionId: "sess-plan-backfill",
        model: { id: "gpt-5.4" },
        provider: {
          id: "prov-chatgpt-plan",
          authKind: "chatgpt_plan",
          apiShape: "plan",
        },
        credentials: async () => ({
          accessToken: fakePlanToken,
          accountId: "acct_test_plan_1",
          expiresAt: Date.now() + 3600_000,
        }),
      }),
    );

    let modelUsageEv: Extract<HarnessEvent, { type: "model_usage" }> | undefined;
    try {
      const events = await collectEvents(session.runTurn("Reply briefly."));
      modelUsageEv = events.find(
        (e): e is Extract<HarnessEvent, { type: "model_usage" }> => e.type === "model_usage",
      );
      assert.ok(events.some((e) => e.type === "turn_end" && e.stopReason === "end_turn"));
    } finally {
      await session.close();
    }

    assert.ok(modelUsageEv, "model_usage event must be emitted from model.end");
    assert.equal(modelUsageEv.usage.tokensIn, 777);
    assert.equal(modelUsageEv.usage.tokensOut, 123);
    const responseExchanges = captured.filter((ex) => ex.requestBody !== null);
    assert.equal(
      responseExchanges.length,
      1,
      "onLlmExchange must emit exactly once for the model call with backfilled usage",
    );
    const respEx = responseExchanges[0];
    assert.equal(respEx?.tokensIn, 777, "onLlmExchange tokensIn must be backfilled from model.end");
    assert.equal(
      respEx?.tokensOut,
      123,
      "onLlmExchange tokensOut must be backfilled from model.end",
    );
    assert.equal(respEx?.cacheReadTokens, 200);
    assert.equal(respEx?.reasoningTokens, 21);
  });

  it("forwards effort 'max', temperature, and top_p to OpenAI-compatible requests and captures server time_info.completion_time", async () => {
    const captured: LlmExchangeRecord[] = [];
    const seenBodies: Record<string, unknown>[] = [];
    const plugin = createLibfxHarnessPlugin({
      runId: "run-sampling-1",
      campaignId: "cmp-sampling-1",
      onLlmExchange: (ex) => {
        captured.push(ex);
      },
      fetch: async (_url, init) => {
        const rawBody = init?.body;
        if (typeof rawBody === "string") {
          seenBodies.push(JSON.parse(rawBody) as Record<string, unknown>);
        } else if (rawBody instanceof Uint8Array) {
          seenBodies.push(
            JSON.parse(Buffer.from(rawBody).toString("utf8")) as Record<string, unknown>,
          );
        } else if (rawBody instanceof ArrayBuffer) {
          seenBodies.push(
            JSON.parse(Buffer.from(rawBody).toString("utf8")) as Record<string, unknown>,
          );
        }
        return sseStreamResponse([
          {
            data: {
              id: "chatcmpl_fast_1",
              choices: [{ index: 0, delta: { role: "assistant", content: "Done." } }],
            },
          },
          {
            data: {
              id: "chatcmpl_fast_1",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 120, completion_tokens: 400 },
              time_info: { completion_time: 0.2 },
            },
          },
        ]);
      },
    });

    const session = await plugin.openSession({
      sessionId: "sess-sampling-max",
      role: "worker",
      model: {
        id: "fast-coder-test",
        effort: "max",
        temperature: 1.0,
        topP: 0.95,
      },
      provider: {
        id: "prv-fast",
        authKind: "api_key",
        apiShape: "openai_chat",
        baseUrl: "https://api.example.invalid/v1",
      },
      instructions: "Be brief.",
      credentials: async () => ({ apiKey: "synthetic-test-key" }),
      tools: [],
    });

    let modelUsageEv: Extract<HarnessEvent, { type: "model_usage" }> | undefined;
    try {
      const events = await collectEvents(session.runTurn("Hello"));
      modelUsageEv = events.find(
        (e): e is Extract<HarnessEvent, { type: "model_usage" }> => e.type === "model_usage",
      );
    } finally {
      await session.close();
    }

    assert.equal(seenBodies.length, 1);
    assert.equal(seenBodies[0]?.reasoning_effort, "max");
    assert.equal(seenBodies[0]?.temperature, 1.0);
    assert.equal(seenBodies[0]?.top_p, 0.95);

    assert.ok(modelUsageEv, "expected model_usage event");
    assert.equal(modelUsageEv.usage.tokensOut, 400);
    assert.equal(modelUsageEv.usage.serverCompletionMs, 200);

    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.tokensOut, 400);
    assert.equal(captured[0]?.serverCompletionMs, 200);
  });

  it("models Codex/ChatGPT subscription cost with OpenAI API pricing by default and respects toggle OFF", async () => {
    const fakePlanToken = [
      Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
      Buffer.from(
        JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_cost_1" } }),
      ).toString("base64url"),
      "sig",
    ].join(".");

    const makeSse = () =>
      [
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}`,
        `data: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_cost_1",
            status: "completed",
            usage: {
              input_tokens: 100_000,
              output_tokens: 10_000,
              input_tokens_details: { cached_tokens: 80_000 },
            },
          },
        })}`,
        "",
      ].join("\n\n");

    const runCase = async (enabled: boolean) => {
      const captured: LlmExchangeRecord[] = [];
      const plugin = createLibfxHarnessPlugin({
        runId: "run-sub-pricing",
        onLlmExchange: (ex) => {
          captured.push(ex);
        },
        getModelSubscriptionCostWithApiPricing: () => enabled,
        fetch: async () =>
          new Response(makeSse(), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
      });
      const session = await plugin.openSession(
        baseSpec({
          sessionId: `sess-sub-pricing-${enabled ? "on" : "off"}`,
          model: { id: "gpt-6.2-sol" },
          provider: {
            id: "prv-codex",
            authKind: "chatgpt_plan",
            apiShape: "plan",
          },
          credentials: async () => ({
            accessToken: fakePlanToken,
            accountId: "acct_cost_1",
            expiresAt: Date.now() + 3_600_000,
          }),
        }),
      );
      try {
        const events = await collectEvents(session.runTurn("Test cost."));
        const usageEv = events.find(
          (e): e is Extract<HarnessEvent, { type: "model_usage" }> => e.type === "model_usage",
        );
        return { usageEv, captured: captured.find((ex) => ex.requestBody !== null) };
      } finally {
        await session.close();
      }
    };

    // gpt-6.2-sol: 20k uncached * $2/1M ($0.04) + 80k cached * $0.10/1M ($0.008) + 10k out * $10/1M ($0.10) = $0.148
    const onRes = await runCase(true);
    assert.equal(onRes.usageEv?.usage.costUsd, 0.148);
    assert.equal(onRes.captured?.costUsd, 0.148);

    const offRes = await runCase(false);
    assert.equal(offRes.usageEv?.usage.costUsd, null);
    assert.equal(offRes.captured?.costUsd, null);
  });
});
