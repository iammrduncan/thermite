import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessEvent, HarnessSessionSpec, HarnessTool } from "@thermite/core/plugin";
import {
  capToolOutput,
  createInMemoryPersistence,
  createLibfxHarnessPlugin,
  createReadToolOutputTool,
  createToolOutputBufferStore,
  DEFAULT_STALL_MS,
  HOST_TOOL_CAP_BYTES,
  laneSessionId,
  readToolOutputBuffer,
  safeSid,
  TOOL_OUTPUT_BUFFER_SCHEME,
} from "../src/index.ts";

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

function textChunks(text: string): unknown[] {
  return [
    {
      id: "chatcmpl-p1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    },
    {
      id: "chatcmpl-p1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    },
    {
      id: "chatcmpl-p1",
      object: "chat.completion.chunk",
      choices: [],
      usage: { prompt_tokens: 50, completion_tokens: 10 },
    },
  ];
}

function toolCallChunks(
  calls: readonly { id: string; name: string; args: Record<string, unknown> }[],
): unknown[] {
  return [
    ...calls.map((c, idx) => ({
      id: "chatcmpl-p1-tools",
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
      id: "chatcmpl-p1-tools",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    },
    {
      id: "chatcmpl-p1-tools",
      object: "chat.completion.chunk",
      choices: [],
      usage: { prompt_tokens: 80, completion_tokens: 20 },
    },
  ];
}

function baseSpec(overrides: Partial<HarnessSessionSpec> = {}): HarnessSessionSpec {
  return {
    sessionId: "sess-p1-default",
    role: "worker",
    model: { id: "mock-model" },
    provider: {
      id: "mock-openai",
      authKind: "api_key",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1/mock-v1",
    },
    credentials: async () => ({ apiKey: "mock-key" }),
    instructions: "You are a P1 test worker.",
    tools: [],
    ...overrides,
  };
}

async function collectEvents(iter: AsyncIterable<HarnessEvent>): Promise<HarnessEvent[]> {
  const out: HarnessEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

describe("REQ-094 / GOAL-05: virtualized capToolOutput, default stallMs, and lane-persistent sessions", () => {
  it("spills >60 KiB UTF-8 tool output into bounded LRU virtual buffer with head+tail snippet and paginated chunk readback", async () => {
    const store = createToolOutputBufferStore({ maxEntries: 3, maxTotalBytes: 256 * 1024 });
    const lines = Array.from(
      { length: 1_500 },
      (_, i) => `L${String(i).padStart(4, "0")}: ${"🚀漢x".repeat(8)}`,
    );
    const huge = lines.join("\n");
    const rawBytes = new TextEncoder().encode(huge).byteLength;
    assert.ok(rawBytes > HOST_TOOL_CAP_BYTES);

    const capped = String(await capToolOutput(huge, { callId: "call_huge_1", bufferStore: store }));
    const cappedBytes = new TextEncoder().encode(capped).byteLength;
    assert.ok(cappedBytes <= HOST_TOOL_CAP_BYTES, `capped ${cappedBytes} > ${HOST_TOOL_CAP_BYTES}`);
    assert.equal(
      capped.includes("\uFFFD"),
      false,
      "UTF-8 slicing must never emit replacement chars",
    );
    assert.ok(capped.includes("L0000:"), "snippet must retain informative head");
    assert.ok(capped.includes("L1499:"), "snippet must retain informative tail");
    const expectedId = `${TOOL_OUTPUT_BUFFER_SCHEME}call_huge_1`;
    assert.ok(capped.includes(expectedId), "snippet must include exact virtual buffer ID");
    assert.ok(capped.includes("1500 lines"), "snippet must include exact line count");
    assert.ok(capped.includes(`${rawBytes} bytes`), "snippet must include exact byte count");

    // Chunked readback via helper and bare/full buffer ID
    const page1 = readToolOutputBuffer(store, expectedId, 0, 3);
    assert.ok(page1);
    assert.equal(page1.bufferId, expectedId);
    assert.equal(page1.offset, 0);
    assert.equal(page1.linesReturned, 3);
    assert.equal(page1.totalLines, 1_500);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextOffset, 3);
    assert.ok(page1.content.startsWith("L0000:"));
    assert.ok(page1.content.includes("L0002:"));

    const midPage = readToolOutputBuffer(store, "call_huge_1", 750, 2);
    assert.ok(midPage);
    assert.equal(midPage.linesReturned, 2);
    assert.ok(midPage.content.includes("L0750:"));
    assert.ok(midPage.content.includes("L0751:"));

    const tailPage = readToolOutputBuffer(store, expectedId, 1498, 10);
    assert.ok(tailPage);
    assert.equal(tailPage.linesReturned, 2);
    assert.equal(tailPage.hasMore, false);
    assert.equal(tailPage.nextOffset, null);
    assert.ok(tailPage.content.includes("L1499:"));

    // Tool wrapper read_tool_output works cleanly and handles missing/evicted IDs
    const readTool = createReadToolOutputTool(store);
    const ac = new AbortController();
    const toolOut = String(
      await readTool.execute(
        { bufferId: expectedId, offset: 1499, limit: 1 },
        { signal: ac.signal, callId: "rd-tool-1" },
      ),
    );
    assert.ok(toolOut.includes("L1499:"));
    assert.ok(toolOut.includes("EOF"));

    // LRU eviction: store has maxEntries=3. Add call_2, call_3, touch call_huge_1 so call_2 becomes LRU, then add call_4 -> call_2 evicted!
    store.put("call_2", "second-entry\nline2");
    store.put("call_3", "third-entry\nline2");
    assert.equal(store.size, 3);
    assert.ok(
      store.read(expectedId, { offset: 0, limit: 1 }),
      "touching call_huge_1 refreshes LRU",
    );
    store.put("call_4", "fourth-entry\nline2");
    assert.equal(store.size, 3);
    assert.equal(store.get("call_2"), undefined, "least-recently-used entry must be evicted");
    assert.ok(store.get(expectedId), "recently-read entry must remain retained");
    assert.ok(store.get("call_3"));
    assert.ok(store.get("call_4"));

    const missOut = String(
      await readTool.execute(
        { bufferId: "buffer://tool-output/call_2" },
        { signal: ac.signal, callId: "rd-miss" },
      ),
    );
    assert.match(missOut, /not found or has been evicted/i);
    assert.ok(missOut.includes(expectedId));

    // Single gigantic line exceeding maxBytes on readback is truncated safely on UTF-8 boundary
    const singleLongLine = "🚀".repeat(20_000);
    store.put("single_giant", singleLongLine);
    const giantRead = store.read("single_giant", { offset: 0, limit: 5, maxBytes: 512 });
    assert.ok(giantRead);
    assert.equal(giantRead.truncated, true);
    assert.ok(new TextEncoder().encode(giantRead.content).byteLength <= 512);
    assert.equal(giantRead.content.includes("\uFFFD"), false);
  });

  it("wires default stallMs (120_000 ms) when unset instead of disabled, and honors explicit overrides / opt-out", async () => {
    assert.equal(DEFAULT_STALL_MS, 120_000);

    const makeHangingFetch = () => async (_url: string, init: RequestInit) => {
      const enc = new TextEncoder();
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        async start(ctrl) {
          ctrl.enqueue(enc.encode(": keep-alive\n\n"));
          await delay(400, undefined, { signal: init.signal ?? undefined }).catch(() => {});
          if (!cancelled && !init.signal?.aborted) {
            ctrl.enqueue(
              enc.encode(
                `data: ${JSON.stringify({
                  id: "cmpl-late",
                  object: "chat.completion.chunk",
                  choices: [
                    {
                      index: 0,
                      delta: { role: "assistant", content: "finally" },
                      finish_reason: null,
                    },
                  ],
                })}\n\ndata: ${JSON.stringify({
                  id: "cmpl-late",
                  object: "chat.completion.chunk",
                  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                })}\n\ndata: [DONE]\n\n`,
              ),
            );
            ctrl.close();
          }
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    // 1. Default stall guard fires automatically when turnOpts.limits.stallMs is omitted
    const pluginWithDefaultStall = createLibfxHarnessPlugin({
      defaultStallMs: 45,
      fetch: makeHangingFetch(),
    });
    const s1 = await pluginWithDefaultStall.openSession(baseSpec({ sessionId: "sess-def-stall" }));
    try {
      const t0 = Date.now();
      const evs = await collectEvents(s1.runTurn("hang without limits"));
      const elapsed = Date.now() - t0;
      const end = evs.find((e) => e.type === "turn_end");
      assert.ok(elapsed < 300, `expected defaultStallMs abort < 300ms, took ${elapsed}ms`);
      assert.ok(end && end.type === "turn_end" && end.stopReason === "error");
      assert.match(end.error ?? "", /stalled after 45ms/i);
    } finally {
      await s1.close();
    }

    // 2. Explicit limits.stallMs: 0 disables stall guard cleanly
    const s2 = await pluginWithDefaultStall.openSession(baseSpec({ sessionId: "sess-no-stall" }));
    try {
      const evs = await collectEvents(s2.runTurn("wait patiently", { limits: { stallMs: 0 } }));
      const end = evs.find((e) => e.type === "turn_end");
      assert.deepEqual(end, { type: "turn_end", stopReason: "end_turn" });
      const text = evs
        .filter((e) => e.type === "text_delta")
        .map((e) => e.delta)
        .join("");
      assert.equal(text, "finally");
    } finally {
      await s2.close();
    }
  });

  it("supports lane-persistent resume: true across attempts (safeSid / laneSessionId) and crash-handoff follow-up", async () => {
    // Verify safeSid & laneSessionId formatting and 128-char bound
    assert.equal(safeSid("run 1", "lane/0", 2), "run-1-lane-0-2");
    const longSid = laneSessionId(`run_${"a".repeat(120)}`, "lane_0", 3, 7);
    assert.ok(longSid.length <= 128);
    assert.match(longSid, /^[A-Za-z0-9._-]+$/);

    const persistence = createInMemoryPersistence();
    const sid = laneSessionId("run-gpu-42", "lane-0", 1);
    const seenBodies: string[] = [];
    let toolRuns = 0;

    const inspectTool: HarnessTool = {
      name: "inspect_file",
      description: "Reads a file once",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
      idempotent: true,
      async execute(input) {
        toolRuns += 1;
        return `FILE_CONTENT:${String((input as { path?: string })?.path ?? "unknown")}`;
      },
    };

    // Attempt 1: starts fresh lane session with resume: true and completes cleanly
    let callNum = 0;
    const plugin1 = createLibfxHarnessPlugin({
      checkpointAfterBytes: 1,
      async fetch(_url, init) {
        callNum += 1;
        seenBodies.push(new TextDecoder().decode(init.body as Uint8Array));
        if (callNum === 1) {
          return sseResponse(
            toolCallChunks([{ id: "c1", name: "inspect_file", args: { path: "kernel.cu" } }]),
          );
        }
        return sseResponse(textChunks("Attempt 1 complete"));
      },
    });
    const session1 = await plugin1.openSession(
      baseSpec({ sessionId: sid, laneId: "lane-0", tools: [inspectTool], persistence }),
    );
    try {
      const evs = await collectEvents(
        session1.runTurn("Attempt 1: inspect kernel.cu", { resume: true, turnId: "att-1" }),
      );
      assert.deepEqual(
        evs.find((e) => e.type === "turn_end"),
        { type: "turn_end", stopReason: "end_turn" },
      );
    } finally {
      await session1.close();
    }
    assert.equal(toolRuns, 1);

    // Attempt 2: re-opens SAME lane sessionId + persistence with resume: true and a new prompt.
    // Persisted history from Attempt 1 MUST be present in the model request!
    let att2Calls = 0;
    const plugin2 = createLibfxHarnessPlugin({
      checkpointAfterBytes: 1,
      async fetch(_url, init) {
        att2Calls += 1;
        seenBodies.push(new TextDecoder().decode(init.body as Uint8Array));
        if (att2Calls === 1) {
          return sseResponse(
            toolCallChunks([{ id: "c2", name: "inspect_file", args: { path: "header.cuh" } }]),
          );
        }
        // Simulate crash/handoff interruption on 2nd model call of Attempt 2
        await delay(400, undefined, { signal: init.signal ?? undefined }).catch(() => {});
        throw new DOMException("Aborted", "AbortError");
      },
    });
    const session2 = await plugin2.openSession(
      baseSpec({ sessionId: sid, laneId: "lane-0", tools: [inspectTool], persistence }),
    );
    try {
      for await (const ev of session2.runTurn("Attempt 2: check header.cuh", {
        resume: true,
        turnId: "att-2",
      })) {
        if (ev.type === "tool_end" && ev.callId === "c2") {
          await session2.cancel("handoff");
        }
      }
    } finally {
      await session2.close();
    }
    assert.equal(toolRuns, 2);
    const att2FirstBody = seenBodies[2] ?? "";
    assert.ok(
      att2FirstBody.includes("FILE_CONTENT:kernel.cu"),
      "Attempt 2 must retain Attempt 1's persisted tool history",
    );
    assert.ok(
      att2FirstBody.includes("Attempt 2: check header.cuh"),
      "Attempt 2 must send the new attempt prompt when prior turn completed cleanly",
    );

    // Attempt 3: resumes the handoff-interrupted turn (0 duplicate c2 runs) AND then runs Attempt 3 prompt!
    let att3Calls = 0;
    const plugin3 = createLibfxHarnessPlugin({
      checkpointAfterBytes: 1,
      async fetch(_url, init) {
        att3Calls += 1;
        seenBodies.push(new TextDecoder().decode(init.body as Uint8Array));
        if (att3Calls === 1) return sseResponse(textChunks("Recovered Attempt 2"));
        return sseResponse(textChunks("Finished Attempt 3"));
      },
    });
    const session3 = await plugin3.openSession(
      baseSpec({ sessionId: sid, laneId: "lane-0", tools: [inspectTool], persistence }),
    );
    try {
      const evs3 = await collectEvents(
        session3.runTurn("Attempt 3: final patch", { resume: true, turnId: "att-3" }),
      );
      const text3 = evs3
        .filter((e) => e.type === "text_delta")
        .map((e) => e.delta)
        .join("");
      assert.equal(toolRuns, 2, "c2 tool MUST NOT re-execute during crash-resume");
      assert.equal(att3Calls, 2, "must resume open turn first, then execute follow-up prompt");
      assert.ok(text3.includes("Recovered Attempt 2"));
      assert.ok(text3.includes("Finished Attempt 3"));
      assert.deepEqual(
        evs3.find((e) => e.type === "turn_end"),
        { type: "turn_end", stopReason: "end_turn" },
      );
      assert.ok((seenBodies.at(-1) ?? "").includes("Attempt 3: final patch"));
    } finally {
      await session3.close();
    }
  });
});
