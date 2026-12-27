import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HarnessEvent, HarnessSessionSpec } from "@thermite/core/plugin";
import { createLibfxHarnessPlugin } from "../src/index.ts";

function sseResponse(chunks: readonly unknown[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const chunk of chunks) {
        ctrl.enqueue(enc.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      }
      ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
      ctrl.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("Bug 2: harness-libfx instruction byte ceiling", () => {
  it("caps >65536-byte UTF-8 instructions cleanly without throwing libfx RangeError", async () => {
    const enc = new TextEncoder();
    // Multi-byte UTF-8 instructions well above libfx's 65,536-byte hard ceiling.
    const hugeInstructions = [
      "HEAD_CORE_INSTRUCTIONS: Always follow owner constraints.",
      `${"🚀漢—instruction-line\n".repeat(4_500)}`,
      "TAIL_STEERING_SENTINEL: Operator override for this turn.",
    ].join("\n\n");
    assert.ok(
      enc.encode(hugeInstructions).byteLength > 65_536,
      "precondition: raw instructions must exceed 65536 UTF-8 bytes",
    );

    let capturedBody = "";
    const harness = createLibfxHarnessPlugin({
      fetch: async (_url, init) => {
        capturedBody =
          typeof init.body === "string"
            ? init.body
            : init.body instanceof Uint8Array
              ? new TextDecoder().decode(init.body)
              : "";
        return sseResponse([
          {
            id: "cmpl-cap-1",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }],
          },
          {
            id: "cmpl-cap-1",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          },
        ]);
      },
    });

    const spec: HarnessSessionSpec = {
      sessionId: "sess-over-64k",
      role: "research",
      laneId: "zig_timings",
      model: { id: "mock-model" },
      provider: {
        id: "prov-mock",
        authKind: "api_key",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1/v1",
      },
      credentials: async () => ({ apiKey: "mock-key" }),
      instructions: hugeInstructions,
      tools: [],
    };

    const session = await harness.openSession(spec);
    try {
      const events: HarnessEvent[] = [];
      for await (const ev of session.runTurn("Ping")) {
        events.push(ev);
      }
      const turnEnd = events.find((e) => e.type === "turn_end");
      assert.equal(turnEnd?.type, "turn_end");
      assert.equal(turnEnd.stopReason, "end_turn");

      const parsed = JSON.parse(capturedBody) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const sysMsg = parsed.messages?.find((m) => m.role === "system" || m.role === "developer");
      assert.ok(sysMsg, "expected system/developer instructions message in request");
      assert.ok(
        enc.encode(sysMsg.content).byteLength <= 65_536,
        `expected capped instructions <= 65536 bytes, got ${enc.encode(sysMsg.content).byteLength}`,
      );
      assert.ok(sysMsg.content.includes("HEAD_CORE_INSTRUCTIONS"));
      assert.ok(sysMsg.content.includes("TAIL_STEERING_SENTINEL"));
    } finally {
      await session.close();
    }
  });
});
