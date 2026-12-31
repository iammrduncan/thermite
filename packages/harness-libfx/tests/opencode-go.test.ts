import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OPENCODE_GO_USER_AGENT } from "@thermite/core";
import type * as P from "@thermite/core/plugin";
import {
  formatOpenCodeSessionId,
  OPENCODE_GO_DEFAULT_BASE_URL,
  OPENCODE_GO_SESSION_HEADER,
} from "@thermite/core/providers";
import { createInMemoryPersistence, createLibfxHarnessPlugin } from "../src/index.ts";

function sseResponse(lines: readonly string[]): Response {
  const body = `${lines.join("\n\n")}\n\n`;
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function chatSse(text: string, id = "chatcmpl-1"): Response {
  return sseResponse([
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    })}`,
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 4 },
    })}`,
    "data: [DONE]",
  ]);
}

async function collectEvents(iter: AsyncIterable<P.HarnessEvent>): Promise<P.HarnessEvent[]> {
  const out: P.HarnessEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

describe("harness-libfx OpenCode Go support", () => {
  it("sends stable x-opencode-session across turns/tools of one session, distinct across sessions, with honest User-Agent", async () => {
    const seen: Array<{ url: string; headers: Headers }> = [];
    let callCount = 0;

    const plugin = createLibfxHarnessPlugin({
      maxRetries: 0,
      fetch: async (input, init) => {
        seen.push({ url: String(input), headers: new Headers(init?.headers) });
        callCount += 1;
        // First model call in session A triggers a tool call so turn 1 performs two model requests.
        if (callCount === 1) {
          return sseResponse([
            `data: ${JSON.stringify({
              id: "chatcmpl-tool-1",
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_ping_1",
                        type: "function",
                        function: { name: "ping", arguments: '{"value":"ok"}' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}`,
            `data: ${JSON.stringify({
              id: "chatcmpl-tool-1",
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            })}`,
            "data: [DONE]",
          ]);
        }
        return chatSse(`reply-${callCount}`, `chatcmpl-${callCount}`);
      },
    });

    const pingTool: P.HarnessTool = {
      name: "ping",
      description: "Echoes value",
      inputSchema: { type: "object", properties: { value: { type: "string" } } },
      idempotent: true,
      execute: async (input) => JSON.stringify(input),
    };

    // Session A: native kind "opencode-go" (baseUrl omitted -> defaults to OpenCode Go endpoint)
    const sessionA = await plugin.openSession({
      sessionId: "run_42-lane_1-e0",
      role: "worker",
      model: { id: "deepseek-v4.1-flash" },
      provider: {
        id: "prv_opencode_go",
        kind: "opencode-go",
        authKind: "api_key",
        apiShape: "openai_chat",
      },
      instructions: "Test worker.",
      credentials: async () => ({ apiKey: "test-go-key" }),
      tools: [pingTool],
      persistence: createInMemoryPersistence(),
    });
    try {
      const ev1 = await collectEvents(sessionA.runTurn("first turn"));
      assert.equal(ev1.at(-1)?.type, "turn_end");
      assert.equal(
        (ev1.at(-1) as Extract<P.HarnessEvent, { type: "turn_end" }>).stopReason,
        "end_turn",
      );

      const ev2 = await collectEvents(sessionA.runTurn("second turn"));
      assert.equal(ev2.at(-1)?.type, "turn_end");
      assert.equal(
        (ev2.at(-1) as Extract<P.HarnessEvent, { type: "turn_end" }>).stopReason,
        "end_turn",
      );
    } finally {
      await sessionA.close();
    }

    // Session B: Custom OpenAI-compatible (local-openai) pointing at OpenCode Go URL
    const sessionB = await plugin.openSession({
      sessionId: "run_42-lane_2-e0",
      role: "teacher",
      model: { id: "deepseek-v4.1-flash" },
      provider: {
        id: "prv_custom_go",
        kind: "local-openai",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: OPENCODE_GO_DEFAULT_BASE_URL,
      },
      instructions: "Test teacher.",
      credentials: async () => ({ apiKey: "test-go-key-2" }),
      tools: [],
      persistence: createInMemoryPersistence(),
    });
    try {
      const evB = await collectEvents(sessionB.runTurn("session b turn"));
      assert.equal(
        (evB.at(-1) as Extract<P.HarnessEvent, { type: "turn_end" }>).stopReason,
        "end_turn",
      );
    } finally {
      await sessionB.close();
    }

    // 3 calls from session A (2 in turn 1 via tool loop + 1 in turn 2), 1 call from session B
    assert.equal(seen.length, 4);
    const expectedA = formatOpenCodeSessionId("run_42-lane_1-e0");
    const expectedB = formatOpenCodeSessionId("run_42-lane_2-e0");
    for (const req of seen.slice(0, 3)) {
      assert.equal(req.url, `${OPENCODE_GO_DEFAULT_BASE_URL}/chat/completions`);
      assert.equal(req.headers.get(OPENCODE_GO_SESSION_HEADER), expectedA);
      assert.equal(req.headers.get("user-agent"), OPENCODE_GO_USER_AGENT);
    }
    assert.equal(seen[3]?.url, `${OPENCODE_GO_DEFAULT_BASE_URL}/chat/completions`);
    assert.equal(seen[3]?.headers.get(OPENCODE_GO_SESSION_HEADER), expectedB);
    assert.equal(seen[3]?.headers.get("user-agent"), OPENCODE_GO_USER_AGENT);
    assert.notEqual(expectedA, expectedB);
  });

  it("does not attach OpenCode Go headers to unrelated providers or spoofed hostnames and respects explicit headers", async () => {
    const seen: Array<{ url: string; headers: Headers }> = [];
    const plugin = createLibfxHarnessPlugin({
      maxRetries: 0,
      fetch: async (input, init) => {
        seen.push({ url: String(input), headers: new Headers(init?.headers) });
        return chatSse("ok");
      },
    });

    const cases: Array<P.HarnessSessionSpec["provider"]> = [
      {
        id: "prv_openai",
        kind: "openai",
        authKind: "api_key",
        apiShape: "openai_chat",
        baseUrl: "https://api.openai.com/v1",
      },
      {
        id: "prv_spoof",
        kind: "local-openai",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "https://opencode.ai.evil.example/inference/go/openai/v1",
      },
      {
        id: "prv_go_custom_hdrs",
        kind: "opencode-go",
        authKind: "api_key",
        apiShape: "openai_chat",
        baseUrl: OPENCODE_GO_DEFAULT_BASE_URL,
        headers: {
          "x-opencode-session": "ses_explicit_override",
          "User-Agent": "custom-agent/2.0",
        },
      },
    ];

    for (const [idx, provider] of cases.entries()) {
      const session = await plugin.openSession({
        sessionId: `neg-case-${idx}`,
        role: "worker",
        model: { id: "gpt-5" },
        provider,
        instructions: "Test.",
        credentials: async () => ({ apiKey: "test-key" }),
        tools: [],
        persistence: createInMemoryPersistence(),
      });
      try {
        await collectEvents(session.runTurn("hi"));
      } finally {
        await session.close();
      }
    }

    assert.equal(seen.length, 3);
    assert.equal(seen[0]?.headers.get(OPENCODE_GO_SESSION_HEADER), null);
    assert.equal(seen[0]?.headers.get("user-agent"), null);
    assert.equal(seen[1]?.headers.get(OPENCODE_GO_SESSION_HEADER), null);
    assert.equal(seen[1]?.headers.get("user-agent"), null);
    assert.equal(seen[2]?.headers.get(OPENCODE_GO_SESSION_HEADER), "ses_explicit_override");
    assert.equal(seen[2]?.headers.get("user-agent"), "custom-agent/2.0");
  });

  it("stabilizes changing SSE chunk IDs on OpenCode Go streams so libfx avoids ConflictingIdentity", async () => {
    const plugin = createLibfxHarnessPlugin({
      maxRetries: 0,
      fetch: async () =>
        sseResponse([
          `data: ${JSON.stringify({
            id: "chatcmpl-opencode-proxy",
            object: "chat.completion.chunk",
            choices: [
              { index: 0, delta: { role: "assistant", content: "hello " }, finish_reason: null },
            ],
          })}`,
          `data: ${JSON.stringify({
            id: "chatcmpl-upstream-host",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { content: "world" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 15, completion_tokens: 5 },
          })}`,
          "data: [DONE]",
        ]),
    });

    const session = await plugin.openSession({
      sessionId: "opencode-sse-id-1",
      role: "worker",
      model: { id: "deepseek-v4.1-flash" },
      provider: {
        id: "prv_go_sse",
        kind: "opencode-go",
        authKind: "api_key",
        apiShape: "openai_chat",
        baseUrl: OPENCODE_GO_DEFAULT_BASE_URL,
      },
      instructions: "Test.",
      credentials: async () => ({ apiKey: "test-go-key" }),
      tools: [],
      persistence: createInMemoryPersistence(),
    });
    try {
      const events = await collectEvents(session.runTurn("say hello"));
      const text = events
        .filter(
          (e): e is Extract<P.HarnessEvent, { type: "text_delta" }> => e.type === "text_delta",
        )
        .map((e) => e.delta)
        .join("");
      const turnEnd = events.find(
        (e): e is Extract<P.HarnessEvent, { type: "turn_end" }> => e.type === "turn_end",
      );
      assert.equal(text, "hello world");
      assert.equal(turnEnd?.stopReason, "end_turn");
    } finally {
      await session.close();
    }
  });
});
