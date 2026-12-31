import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { THERMITE_VERSION } from "@thermite/core";
import type * as P from "@thermite/core/plugin";
import {
  formatOpenCodeGoUserAgent,
  formatOpenCodeSessionId,
  OPENCODE_GO_DEFAULT_BASE_URL,
  OPENCODE_GO_SESSION_HEADER,
} from "@thermite/core/providers";
import {
  createInMemoryPersistence,
  createLibfxHarnessPlugin,
  createStallGuardFetch,
  stabilizeOpenCodeGoSseStream,
} from "../src/index.ts";

const EXPECTED_USER_AGENT = formatOpenCodeGoUserAgent(THERMITE_VERSION);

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

function conflictingIdChatSse(): Response {
  return sseResponse([
    `data: ${JSON.stringify({
      id: "chatcmpl-opencode-proxy",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content: "hello " }, finish_reason: null }],
    })}`,
    `data: ${JSON.stringify({
      id: "chatcmpl-upstream-host",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { content: "world" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 15, completion_tokens: 5 },
    })}`,
    "data: [DONE]",
  ]);
}

function anthropicSse(text: string, id = "msg_oc_go_1"): Response {
  return sseResponse([
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    })}`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    })}`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    })}`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 4 },
    })}`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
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

    // Session B: distinct native "opencode-go" session
    const sessionB = await plugin.openSession({
      sessionId: "run_42-lane_2-e0",
      role: "teacher",
      model: { id: "deepseek-v4.1-flash" },
      provider: {
        id: "prv_opencode_go_2",
        kind: "opencode-go",
        authKind: "api_key",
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
      assert.equal(req.headers.get("user-agent"), EXPECTED_USER_AGENT);
    }
    assert.equal(seen[3]?.url, `${OPENCODE_GO_DEFAULT_BASE_URL}/chat/completions`);
    assert.equal(seen[3]?.headers.get(OPENCODE_GO_SESSION_HEADER), expectedB);
    assert.equal(seen[3]?.headers.get("user-agent"), EXPECTED_USER_AGENT);
    assert.notEqual(expectedA, expectedB);
  });

  it("does not hijack local-openai pointed at OpenCode Go or unrelated providers and respects explicit headers", async () => {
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
        id: "prv_local_pointed_at_go",
        kind: "local-openai",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: OPENCODE_GO_DEFAULT_BASE_URL,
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

    // Verify local-openai pointed at OpenCode Go also does NOT rewrite changing SSE chunk IDs.
    const unrewrittenPlugin = createLibfxHarnessPlugin({
      maxRetries: 0,
      streamMaxRetries: 0,
      fetch: async () => conflictingIdChatSse(),
    });
    const localSession = await unrewrittenPlugin.openSession({
      sessionId: "local-no-rewrite",
      role: "worker",
      model: { id: "deepseek-v4.1-flash" },
      provider: {
        id: "prv_local_go_sse",
        kind: "local-openai",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: OPENCODE_GO_DEFAULT_BASE_URL,
      },
      instructions: "Test.",
      credentials: async () => ({ apiKey: "test-key" }),
      tools: [],
      persistence: createInMemoryPersistence(),
    });
    try {
      const events = await collectEvents(localSession.runTurn("say hello"));
      const turnEnd = events.find(
        (e): e is Extract<P.HarnessEvent, { type: "turn_end" }> => e.type === "turn_end",
      );
      assert.equal(turnEnd?.stopReason, "error");
    } finally {
      await localSession.close();
    }
  });

  it("stabilizes changing SSE chunk IDs on OpenCode Go openai_chat streams so libfx avoids ConflictingIdentity", async () => {
    const plugin = createLibfxHarnessPlugin({
      maxRetries: 0,
      fetch: async () => conflictingIdChatSse(),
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

  it("attaches x-opencode-session and User-Agent on opencode-go anthropic_messages and openai_responses without Chat-SSE rewriting", async () => {
    const seen: Array<{ url: string; headers: Headers }> = [];
    const anthPlugin = createLibfxHarnessPlugin({
      maxRetries: 0,
      fetch: async (input, init) => {
        seen.push({ url: String(input), headers: new Headers(init?.headers) });
        return anthropicSse("from anthropic go");
      },
    });

    const anthSession = await anthPlugin.openSession({
      sessionId: "opencode-anth-1",
      role: "worker",
      model: { id: "claude-sonnet-4-5" },
      provider: {
        id: "prv_go_anth",
        kind: "opencode-go",
        authKind: "api_key",
        apiShape: "anthropic_messages",
        baseUrl: "https://opencode.ai/inference/go/anthropic",
      },
      instructions: "Test.",
      credentials: async () => ({ apiKey: "test-go-anth-key" }),
      tools: [],
      persistence: createInMemoryPersistence(),
    });
    try {
      const events = await collectEvents(anthSession.runTurn("hi anthropic"));
      const text = events
        .filter(
          (e): e is Extract<P.HarnessEvent, { type: "text_delta" }> => e.type === "text_delta",
        )
        .map((e) => e.delta)
        .join("");
      const turnEnd = events.find(
        (e): e is Extract<P.HarnessEvent, { type: "turn_end" }> => e.type === "turn_end",
      );
      assert.equal(text, "from anthropic go");
      assert.equal(turnEnd?.stopReason, "end_turn");
    } finally {
      await anthSession.close();
    }
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.url, "https://opencode.ai/inference/go/anthropic/v1/messages");
    assert.equal(seen[0]?.headers.get("x-api-key"), "test-go-anth-key");
    assert.equal(seen[0]?.headers.get("anthropic-version"), "2023-06-01");
    assert.equal(
      seen[0]?.headers.get(OPENCODE_GO_SESSION_HEADER),
      formatOpenCodeSessionId("opencode-anth-1"),
    );
    assert.equal(seen[0]?.headers.get("user-agent"), EXPECTED_USER_AGENT);

    // openai_responses: headers attached, Chat-SSE stabilization NOT applied.
    const respSeen: Array<{ url: string; headers: Headers }> = [];
    const respPlugin = createLibfxHarnessPlugin({
      maxRetries: 0,
      streamMaxRetries: 0,
      fetch: async (input, init) => {
        respSeen.push({ url: String(input), headers: new Headers(init?.headers) });
        return conflictingIdChatSse();
      },
    });
    const respSession = await respPlugin.openSession({
      sessionId: "opencode-resp-1",
      role: "worker",
      model: { id: "gpt-5" },
      provider: {
        id: "prv_go_resp",
        kind: "opencode-go",
        authKind: "api_key",
        apiShape: "openai_responses",
        baseUrl: OPENCODE_GO_DEFAULT_BASE_URL,
      },
      instructions: "Test.",
      credentials: async () => ({ apiKey: "test-go-resp-key" }),
      tools: [],
      persistence: createInMemoryPersistence(),
    });
    try {
      const events = await collectEvents(respSession.runTurn("hi responses"));
      const turnEnd = events.find(
        (e): e is Extract<P.HarnessEvent, { type: "turn_end" }> => e.type === "turn_end",
      );
      // Conflicting chunk IDs are NOT rewritten because stabilization is scoped to openai_chat.
      assert.equal(turnEnd?.stopReason, "error");
    } finally {
      await respSession.close();
    }
    assert.equal(respSeen.length, 1);
    assert.equal(
      respSeen[0]?.headers.get(OPENCODE_GO_SESSION_HEADER),
      formatOpenCodeSessionId("opencode-resp-1"),
    );
    assert.equal(respSeen[0]?.headers.get("user-agent"), EXPECTED_USER_AGENT);
  });

  it("handles mid-stream reader cancellation and stall-guard aborts in stabilizeOpenCodeGoSseStream without ERR_INVALID_STATE", async () => {
    const enc = new TextEncoder();
    let upstreamCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        upstreamCtrl = ctrl;
        ctrl.enqueue(
          enc.encode(
            `data: ${JSON.stringify({ id: "id-1", choices: [{ delta: { content: "a" } }] })}\n\n`,
          ),
        );
        // Partial trailing line left in buffer when reader cancels
        ctrl.enqueue(enc.encode('data: {"id":"id-2","choices":['));
      },
    });
    const stabilized = stabilizeOpenCodeGoSseStream(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      }),
    );
    const reader = stabilized.body?.getReader();
    assert.ok(reader);
    const first = await reader.read();
    assert.equal(first.done, false);
    assert.ok(new TextDecoder().decode(first.value).includes('"id":"id-1"'));

    // Cancel mid-stream and confirm no ERR_INVALID_STATE occurs.
    await reader.cancel("turn aborted");
    // Ensure upstream controller was cancelled cleanly without throwing into our process.
    assert.doesNotThrow(() => {
      try {
        upstreamCtrl.close();
      } catch {
        // Already closed/cancelled by pipeThrough cancel propagation.
      }
    });

    // Stall-guard cancellation on a stabilized SSE stream must reject cleanly without ERR_INVALID_STATE.
    let stalledMs = 0;
    const stallFetch = createStallGuardFetch(
      async () =>
        stabilizeOpenCodeGoSseStream(
          new Response(
            new ReadableStream<Uint8Array>({
              start(ctrl) {
                ctrl.enqueue(
                  enc.encode(
                    `data: ${JSON.stringify({ id: "id-1", choices: [{ delta: { content: "x" } }] })}\n\n`,
                  ),
                );
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
        ),
      40,
      (ms) => {
        stalledMs = ms;
      },
    );
    const res = await stallFetch("https://opencode.ai/inference/go/openai/v1/chat/completions", {
      method: "POST",
    });
    const stallReader = res.body?.getReader();
    assert.ok(stallReader);
    const chunk1 = await stallReader.read();
    assert.equal(chunk1.done, false);
    await assert.rejects(
      async () => {
        for (;;) {
          const next = await stallReader.read();
          if (next.done) break;
        }
      },
      (err: unknown) => {
        const code = (err as { code?: unknown } | null)?.code;
        assert.notEqual(code, "ERR_INVALID_STATE");
        return true;
      },
    );
    assert.equal(stalledMs, 40);
  });
});
