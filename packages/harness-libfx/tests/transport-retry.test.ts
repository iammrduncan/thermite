import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessEvent, HarnessSessionSpec, HarnessTool } from "@thermite/core/plugin";
import { FxFencedError } from "libfx";
import {
  computeBackoffMs,
  createInMemoryPersistence,
  createLibfxHarnessPlugin,
  createRetryFetch,
  formatTransportError,
  isContextCapacityError,
  isTransientTransportError,
  type TransportRetryInfo,
} from "../src/index.ts";

function sseResponse(
  chunks: readonly unknown[],
  opts?: { failAfterChunk?: number; error?: Error },
): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (let i = 0; i < chunks.length; i++) {
        if (opts?.failAfterChunk !== undefined && i === opts.failAfterChunk) {
          ctrl.error(
            opts.error ??
              Object.assign(new TypeError("terminated"), {
                cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
              }),
          );
          return;
        }
        ctrl.enqueue(enc.encode(`data: ${JSON.stringify(chunks[i])}\n\n`));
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
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    },
    {
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    },
  ];
}

function toolCallChunks(id: string, name: string, args: Record<string, unknown>): unknown[] {
  return [
    {
      id: "chatcmpl-tools",
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      id: "chatcmpl-tools",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    },
  ];
}

function baseSpec(overrides: Partial<HarnessSessionSpec> = {}): HarnessSessionSpec {
  return {
    sessionId: "sess-transport-retry",
    role: "worker",
    model: { id: "mock-model" },
    provider: {
      id: "local-openai",
      authKind: "local_http",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1/mock-v1",
    },
    credentials: async () => ({ apiKey: "mock-local-key" }),
    instructions: "You are a transport retry test worker.",
    tools: [],
    ...overrides,
  };
}

async function collectEvents(iter: AsyncIterable<HarnessEvent>): Promise<HarnessEvent[]> {
  const out: HarnessEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

function decodeMessages(body: RequestInit["body"]): Array<{ role: string; content: unknown }> {
  const text =
    typeof body === "string"
      ? body
      : body instanceof Uint8Array
        ? new TextDecoder().decode(body)
        : "";
  const parsed = JSON.parse(text) as { messages?: Array<{ role: string; content: unknown }> };
  return parsed.messages ?? [];
}

describe("transport error diagnostics, classification, and backoff", () => {
  it("formats nested error causes, codes, syscalls, HTTP statuses, AggregateErrors, and cycles while redacting secrets", () => {
    const sockErr = Object.assign(new Error("other side closed"), {
      code: "UND_ERR_SOCKET",
      syscall: "read",
    });
    const streamErr = new TypeError("terminated", { cause: sockErr });
    const formatted = formatTransportError(new Error("HostStreamFailed"), streamErr);
    assert.ok(formatted.startsWith("HostStreamFailed: terminated"));
    assert.ok(formatted.includes("UND_ERR_SOCKET"));
    assert.ok(formatted.includes("other side closed"));
    assert.ok(formatted.includes("read"));

    const httpErr = Object.assign(new Error("Bad Gateway"), { status: 502 });
    assert.equal(formatTransportError(httpErr), "HTTP 502: Bad Gateway");

    // AbortSignal.timeout() throws DOMException with name="TimeoutError" and numeric code 23;
    // formatTransportError must preserve "TimeoutError" so downstream classifiers see it.
    const timeoutErr = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const formattedTimeout = formatTransportError(timeoutErr);
    assert.ok(
      formattedTimeout.includes("TimeoutError"),
      `expected TimeoutError in ${formattedTimeout}`,
    );
    assert.ok(formattedTimeout.includes("aborted due to timeout"));
    assert.equal(isTransientTransportError(timeoutErr), true);
    assert.equal(isTransientTransportError(new Error("HostStreamFailed"), timeoutErr), true);

    const agg = new AggregateError(
      [
        Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
        Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
      ],
      "fetch failed",
    );
    const aggFormatted = formatTransportError(agg);
    assert.ok(aggFormatted.includes("fetch failed"));
    assert.ok(aggFormatted.includes("ECONNREFUSED"));
    assert.ok(aggFormatted.includes("ETIMEDOUT"));

    // Circular cause reference must not loop infinitely.
    const cyclic: Error & { cause?: unknown } = new Error("looping");
    cyclic.cause = cyclic;
    assert.equal(formatTransportError(cyclic), "looping");

    // Secrets in message, URL userinfo, query string, and nested causes must be redacted.
    const fakeProjKey = ["sk", "proj", "secret1234567890"].join("-");
    const secretCause = Object.assign(
      new Error(
        `connect failed to https://admin:supersecret@proxy.example/v1?api_key=${fakeProjKey} ` +
          "Bearer my_bearer_token_9876543210 authorization: verysecretvalue123456",
      ),
      { code: "ECONNRESET" },
    );
    const redacted = formatTransportError(new Error("HostStreamFailed"), secretCause);
    assert.ok(redacted.includes("ECONNRESET"));
    assert.equal(redacted.includes("supersecret"), false);
    assert.equal(redacted.includes(fakeProjKey), false);
    assert.equal(redacted.includes("my_bearer_token_9876543210"), false);
    assert.equal(redacted.includes("verysecretvalue123456"), false);
    assert.ok(redacted.includes("[redacted]"));
  });

  it("classifies transient transport errors vs non-retryable errors accurately", () => {
    assert.equal(isTransientTransportError(new Error("HostStreamFailed")), true);
    assert.equal(
      isTransientTransportError(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        }),
      ),
      true,
    );
    assert.equal(
      isTransientTransportError(
        new Error("HostStreamFailed"),
        new TypeError("terminated", {
          cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
        }),
      ),
      true,
    );
    assert.equal(
      isTransientTransportError(Object.assign(new Error("pipe"), { code: "EPIPE" })),
      true,
    );
    assert.equal(
      isTransientTransportError(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })),
      true,
    );
    assert.equal(
      isTransientTransportError(Object.assign(new Error("gateway"), { status: 503 })),
      true,
    );
    assert.equal(
      isTransientTransportError(
        new Error("ReverseProxy read error during body copy: use of closed network connection"),
      ),
      true,
    );

    // Non-retryable errors fail fast.
    assert.equal(isTransientTransportError(new DOMException("Aborted", "AbortError")), false);
    assert.equal(isTransientTransportError(new FxFencedError("fenced")), false);
    assert.equal(
      isTransientTransportError(Object.assign(new Error("Unauthorized"), { status: 401 })),
      false,
    );
    assert.equal(
      isTransientTransportError(Object.assign(new Error("Bad Request"), { status: 400 })),
      false,
    );
    assert.equal(isTransientTransportError(new TypeError("Invalid URL")), false);
    assert.equal(
      isTransientTransportError(new Error("HostStreamFailed"), new Error("boom-from-callback")),
      false,
    );
    assert.equal(
      isTransientTransportError(
        new Error("HostStreamFailed"),
        Object.assign(new Error("Forbidden"), { status: 403 }),
      ),
      false,
    );
  });

  it("classifies context capacity errors distinctly from rate limits, auth, and transient errors", () => {
    // Positives: local libfx ContextCapacityExceeded + major provider context-window errors
    assert.equal(isContextCapacityError(new Error("ContextCapacityExceeded")), true);
    assert.equal(isContextCapacityError("ContextCapacityExceeded"), true);
    assert.equal(
      isContextCapacityError(new Error("HostStreamFailed"), new Error("ContextCapacityExceeded")),
      true,
    );
    assert.equal(
      isContextCapacityError(
        Object.assign(new Error("Request exceeds limit"), {
          status: 400,
          code: "context_length_exceeded",
        }),
      ),
      true,
    );
    assert.equal(
      isContextCapacityError(
        new Error(
          "Provider HTTP 400: This model's maximum context length is 128000 tokens. However, your messages resulted in 131000 tokens.",
        ),
      ),
      true,
    );
    assert.equal(
      isContextCapacityError(
        new Error("Provider HTTP 400: Your input exceeds the context window of this model."),
      ),
      true,
    );
    assert.equal(
      isContextCapacityError(
        new Error("Provider HTTP 400: prompt is too long: 210000 tokens > 200000 maximum"),
      ),
      true,
    );
    assert.equal(
      isContextCapacityError(new Error("Provider HTTP 400: Input is too long for requested model")),
      true,
    );
    assert.equal(
      isContextCapacityError(
        new Error(
          "Provider HTTP 400: The input token count (1050000) exceeds the maximum number of tokens allowed (1048576).",
        ),
      ),
      true,
    );
    assert.equal(isContextCapacityError(new Error("Request contains too many input tokens")), true);
    // Context capacity errors are never transient transport errors, even under HostStreamFailed.
    assert.equal(isTransientTransportError(new Error("ContextCapacityExceeded")), false);
    assert.equal(
      isTransientTransportError(
        new Error("HostStreamFailed"),
        new Error("Your input exceeds the context window of this model."),
      ),
      false,
    );

    // Negatives: rate limits, generic capacity/overload, bad parameters, auth, transport drops
    assert.equal(
      isContextCapacityError(
        Object.assign(new Error("Rate limit reached: too many tokens per minute (TPM)"), {
          status: 429,
        }),
      ),
      false,
    );
    assert.equal(
      isContextCapacityError(
        new Error("rate_limit_exceeded: Request too large on tokens per minute (TPM)"),
      ),
      false,
    );
    assert.equal(isContextCapacityError(new Error("PermissionCapacityExceeded")), false);
    assert.equal(isContextCapacityError(new Error("ServerCapacityExceeded")), false);
    assert.equal(
      isContextCapacityError(
        new Error("Provider HTTP 400: Invalid parameter: max_tokens must be <= 4096"),
      ),
      false,
    );
    assert.equal(isContextCapacityError(new Error("Provider HTTP 404: model_not_found")), false);
    assert.equal(
      isContextCapacityError(Object.assign(new Error("Unauthorized"), { status: 401 })),
      false,
    );
    assert.equal(isContextCapacityError(new Error("HostStreamFailed")), false);
    assert.equal(isContextCapacityError(new DOMException("Aborted", "AbortError")), false);
    assert.equal(isContextCapacityError(new FxFencedError("fenced")), false);
  });

  it("computes exponential backoff with bounded jitter", () => {
    // Default schedule without jitter: 2s -> 6s -> 15s -> 15s.
    assert.equal(computeBackoffMs(0, { jitterRatio: 0 }), 2_000);
    assert.equal(computeBackoffMs(1, { jitterRatio: 0 }), 6_000);
    assert.equal(computeBackoffMs(2, { jitterRatio: 0 }), 15_000);
    assert.equal(computeBackoffMs(3, { jitterRatio: 0 }), 15_000);

    // Deterministic jitter bounds (+/-20%).
    assert.equal(computeBackoffMs(0, { jitterRatio: 0.2, random: () => 0 }), 1_600);
    assert.equal(computeBackoffMs(0, { jitterRatio: 0.2, random: () => 1 }), 2_400);
    assert.equal(computeBackoffMs(2, { jitterRatio: 0.2, random: () => 1 }), 15_000);
  });
});

describe("harness-libfx transient transport & mid-stream retry", () => {
  it("retries pre-header transport throws (ECONNRESET/ETIMEDOUT) and surfaces diagnostics on exhaustion", async () => {
    let calls = 0;
    const retries: TransportRetryInfo[] = [];
    const plugin = createLibfxHarnessPlugin({
      maxRetries: 2,
      retryBaseDelayMs: 5,
      retryJitterRatio: 0,
      onRetry: (info) => retries.push(info),
      async fetch() {
        calls++;
        if (calls === 1) {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
          });
        }
        if (calls === 2) {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
          });
        }
        return sseResponse(textChunks("recovered after socket errors"));
      },
    });

    const session = await plugin.openSession(baseSpec());
    try {
      const evs = await collectEvents(session.runTurn("hello"));
      const waits = evs.filter((e) => e.type === "provider_wait");
      const text = evs
        .filter((e) => e.type === "text_delta")
        .map((e) => e.delta)
        .join("");
      assert.equal(calls, 3);
      assert.equal(text, "recovered after socket errors");
      assert.equal(waits.length, 2);
      assert.ok(waits[0]?.reason.includes("ECONNRESET"));
      assert.ok(waits[1]?.reason.includes("ETIMEDOUT"));
      assert.equal(retries.length, 2);
      assert.equal(retries[0]?.scope, "fetch");
      assert.deepEqual(
        evs.find((e) => e.type === "turn_end"),
        { type: "turn_end", stopReason: "end_turn" },
      );
    } finally {
      await session.close();
    }

    // Exhaustion stops at 1 + maxRetries with rich redacted cause and no double-retry wave.
    const fakeAntKey = ["sk", "ant", "secret1234567890"].join("-");
    let exhaustCalls = 0;
    const exhaustPlugin = createLibfxHarnessPlugin({
      maxRetries: 2,
      retryBaseDelayMs: 5,
      retryJitterRatio: 0,
      async fetch() {
        exhaustCalls++;
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error(`write EPIPE Bearer ${fakeAntKey}`), {
            code: "EPIPE",
          }),
        });
      },
    });
    const exhaustSession = await exhaustPlugin.openSession(baseSpec());
    try {
      const evs = await collectEvents(exhaustSession.runTurn("keep dropping"));
      const end = evs.find((e) => e.type === "turn_end");
      assert.equal(exhaustCalls, 3);
      assert.ok(end && end.type === "turn_end" && end.stopReason === "error");
      assert.ok(end.error?.includes("EPIPE"), `expected EPIPE in ${end.error}`);
      assert.ok(end.error?.includes("3 attempts"), `expected attempt count in ${end.error}`);
      assert.equal(end.error?.includes(fakeAntKey), false);
    } finally {
      await exhaustSession.close();
    }
  });

  it("retries mid-stream HostStreamFailed on Call 1 with original prompt, emits live trace events, and preserves maxTurns", async () => {
    let calls = 0;
    const seenMessages: Array<Array<{ role: string; content: unknown }>> = [];
    const liveEvents: HarnessEvent[] = [];
    const retries: TransportRetryInfo[] = [];

    const plugin = createLibfxHarnessPlugin({
      runId: "run-stream-call1",
      streamMaxRetries: 2,
      streamRetryBaseDelayMs: 5,
      retryJitterRatio: 0,
      onRetry: (info) => retries.push(info),
      onLiveEvent: (_subj, ev) => {
        liveEvents.push(ev);
      },
      async fetch(_url, init) {
        calls++;
        seenMessages.push(decodeMessages(init.body));
        if (calls === 1) {
          return sseResponse(textChunks("partial"), { failAfterChunk: 1 });
        }
        return sseResponse(textChunks("clean completion"));
      },
    });

    const session = await plugin.openSession(baseSpec());
    try {
      // maxTurns: 1 verifies the failed stream attempt did not burn the turn budget.
      const evs = await collectEvents(
        session.runTurn("ORIGINAL TASK", { limits: { maxTurns: 1 } }),
      );
      const waits = evs.filter((e) => e.type === "provider_wait");
      const end = evs.find((e) => e.type === "turn_end");

      assert.equal(calls, 2);
      assert.equal(waits.length, 1);
      assert.ok(waits[0]?.reason.includes("stream_retry"));
      assert.ok(waits[0]?.reason.includes("HostStreamFailed"));
      assert.ok(waits[0]?.reason.includes("UND_ERR_SOCKET"));
      assert.ok(liveEvents.some((e) => e.type === "provider_wait"));
      assert.equal(retries.length, 1);
      assert.equal(retries[0]?.scope, "stream");
      assert.deepEqual(end, { type: "turn_end", stopReason: "end_turn" });

      // Call 2 must re-send the exact original prompt (libfx rolled back uncommitted Call 1).
      assert.deepEqual(seenMessages[1], [
        { role: "system", content: "You are a transport retry test worker." },
        { role: "user", content: "ORIGINAL TASK" },
      ]);
    } finally {
      await session.close();
    }
  });

  it("retries mid-stream HostStreamFailed after completed tool calls with 0 duplicate tool runs and clean history", async () => {
    const persistence = createInMemoryPersistence();
    let calls = 0;
    let toolRuns = 0;
    const seenMessages: Array<Array<{ role: string; content: unknown }>> = [];
    let sendSteerOnWait = true;
    let sessionRef: Awaited<
      ReturnType<ReturnType<typeof createLibfxHarnessPlugin>["openSession"]>
    > | null = null;

    const applyPatch: HarnessTool = {
      name: "apply_patch",
      description: "Non-idempotent workspace mutation",
      inputSchema: { type: "object", properties: { file: { type: "string" } }, required: ["file"] },
      idempotent: false,
      writes: true,
      async execute(input) {
        toolRuns++;
        return `patched:${(input as { file: string }).file}`;
      },
    };

    const plugin = createLibfxHarnessPlugin({
      streamMaxRetries: 3,
      streamRetryBaseDelayMs: 20,
      retryJitterRatio: 0,
      onRetry: (info) => {
        if (info.scope === "stream" && info.attempt === 1 && sendSteerOnWait) {
          sendSteerOnWait = false;
          void sessionRef?.steer("STEER DURING BACKOFF", "steer-wait-1");
        }
      },
      async fetch(_url, init) {
        calls++;
        seenMessages.push(decodeMessages(init.body));
        if (calls === 1) {
          return sseResponse(toolCallChunks("tc_mut_1", "apply_patch", { file: "kernel.cu" }));
        }
        if (calls === 2 || calls === 3) {
          return sseResponse(textChunks("partial mid-turn"), { failAfterChunk: 1 });
        }
        return sseResponse(textChunks("final after recovery"));
      },
    });

    const session = await plugin.openSession(baseSpec({ tools: [applyPatch], persistence }));
    sessionRef = session;
    try {
      const evs = await collectEvents(session.runTurn("optimize kernel", { turnId: "turn-mid-1" }));
      const waits = evs.filter((e) => e.type === "provider_wait");
      const end = evs.find((e) => e.type === "turn_end");

      assert.equal(toolRuns, 1, "completed tool must NEVER execute a second time");
      assert.equal(calls, 4);
      assert.equal(waits.length, 2);
      assert.deepEqual(end, { type: "turn_end", stopReason: "end_turn" });

      // Final call preserves system + original user + assistant tool call + tool result + single continuation.
      const finalMsgs = seenMessages.at(-1) ?? [];
      assert.deepEqual(
        finalMsgs.map((m) => m.role),
        ["system", "user", "assistant", "tool", "user"],
      );
      assert.equal(finalMsgs[1]?.content, "optimize kernel");
      assert.equal(finalMsgs[3]?.content, "patched:kernel.cu");
      assert.ok(String(finalMsgs[4]?.content).includes("STEER DURING BACKOFF"));
      assert.ok(String(finalMsgs[4]?.content).includes("Continue from where you left off"));
    } finally {
      await session.close();
    }
  });

  it("exhausts mid-stream retries cleanly with full redacted diagnostics", async () => {
    let calls = 0;
    const plugin = createLibfxHarnessPlugin({
      streamMaxRetries: 2,
      streamRetryBaseDelayMs: 5,
      retryJitterRatio: 0,
      async fetch() {
        calls++;
        return sseResponse(textChunks("never finishes"), {
          failAfterChunk: 1,
          error: new TypeError("terminated", {
            cause: Object.assign(
              new Error("other side closed Bearer secret_token_abcdef1234567890"),
              { code: "UND_ERR_SOCKET" },
            ),
          }),
        });
      },
    });

    const session = await plugin.openSession(baseSpec());
    try {
      const evs = await collectEvents(session.runTurn("always fails mid-stream"));
      const waits = evs.filter((e) => e.type === "provider_wait");
      const end = evs.find((e) => e.type === "turn_end");

      assert.equal(calls, 3);
      assert.equal(waits.length, 2);
      assert.ok(end && end.type === "turn_end" && end.stopReason === "error");
      assert.ok(end.error?.includes("HostStreamFailed"), `missing HostStreamFailed: ${end.error}`);
      assert.ok(end.error?.includes("UND_ERR_SOCKET"), `missing UND_ERR_SOCKET: ${end.error}`);
      assert.ok(end.error?.includes("after 3 attempts"), `missing attempts: ${end.error}`);
      assert.equal(end.error?.includes("secret_token_abcdef1234567890"), false);
      assert.ok(end.error?.includes("[redacted]"));
    } finally {
      await session.close();
    }
  });

  it("fails fast with 0 retries on non-retryable fetch and stream errors", async () => {
    // 1. Non-retryable pre-header error (Invalid URL)
    let fetchErrCalls = 0;
    const badUrlPlugin = createLibfxHarnessPlugin({
      maxRetries: 3,
      retryBaseDelayMs: 5,
      async fetch() {
        fetchErrCalls++;
        throw new TypeError("Invalid URL");
      },
    });
    const badUrlSession = await badUrlPlugin.openSession(baseSpec());
    try {
      const evs = await collectEvents(badUrlSession.runTurn("bad url"));
      const end = evs.find((e) => e.type === "turn_end");
      assert.equal(fetchErrCalls, 1, "non-retryable fetch throw must fail fast");
      assert.equal(evs.filter((e) => e.type === "provider_wait").length, 0);
      assert.ok(end && end.type === "turn_end" && end.stopReason === "error");
      assert.ok(end.error?.includes("Invalid URL"));
    } finally {
      await badUrlSession.close();
    }

    // 2. Non-retryable mid-stream error (HTTP 401-tagged or logic error)
    let streamErrCalls = 0;
    const nonRetryStreamPlugin = createLibfxHarnessPlugin({
      streamMaxRetries: 3,
      streamRetryBaseDelayMs: 5,
      async fetch() {
        streamErrCalls++;
        return sseResponse(textChunks("partial"), {
          failAfterChunk: 1,
          error: Object.assign(new Error("Invalid API key"), { status: 401 }),
        });
      },
    });
    const nonRetryStreamSession = await nonRetryStreamPlugin.openSession(baseSpec());
    try {
      const evs = await collectEvents(nonRetryStreamSession.runTurn("non-retryable stream"));
      const end = evs.find((e) => e.type === "turn_end");
      assert.equal(streamErrCalls, 1, "non-retryable stream error must fail fast");
      assert.equal(evs.filter((e) => e.type === "provider_wait").length, 0);
      assert.ok(end && end.type === "turn_end" && end.stopReason === "error");
      assert.ok(end.error?.includes("HTTP 401"));
      assert.ok(end.error?.includes("Invalid API key"));
    } finally {
      await nonRetryStreamSession.close();
    }

    // 3. Stale pre-header transport error is cleared once 200 headers arrive, so a subsequent
    // non-retryable libfx error (e.g. MalformedChatCompletionsChunk) does not inherit it or retry.
    let staleCalls = 0;
    const stalePlugin = createLibfxHarnessPlugin({
      maxRetries: 2,
      streamMaxRetries: 2,
      retryBaseDelayMs: 5,
      streamRetryBaseDelayMs: 5,
      retryJitterRatio: 0,
      async fetch() {
        staleCalls++;
        if (staleCalls === 1) {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
          });
        }
        return new Response("data: {bad-json\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const staleSession = await stalePlugin.openSession(baseSpec());
    try {
      const evs = await collectEvents(staleSession.runTurn("recovered then malformed"));
      const end = evs.find((e) => e.type === "turn_end");
      assert.equal(
        staleCalls,
        2,
        "must retry pre-header ECONNRESET once, then fail fast on malformed SSE",
      );
      assert.equal(evs.filter((e) => e.type === "provider_wait").length, 1);
      assert.ok(end && end.type === "turn_end" && end.stopReason === "error");
      assert.ok(
        end.error?.includes("MalformedChatCompletionsChunk"),
        `expected MalformedChatCompletionsChunk, got: ${end.error}`,
      );
      assert.equal(
        end.error?.includes("ECONNRESET"),
        false,
        `stale pre-header ECONNRESET must not leak into error: ${end.error}`,
      );
    } finally {
      await staleSession.close();
    }
  });

  it("aborts immediately during backoff on AbortSignal, session.cancel, wallMs, and createRetryFetch signal", async () => {
    // 1. turnOpts.signal aborts during a 60s mid-stream retry backoff
    {
      let calls = 0;
      const plugin = createLibfxHarnessPlugin({
        streamMaxRetries: 3,
        streamRetryBaseDelayMs: 60_000,
        streamRetryMaxDelayMs: 60_000,
        retryJitterRatio: 0,
        async fetch() {
          calls++;
          return sseResponse(textChunks("drop"), { failAfterChunk: 1 });
        },
      });
      const session = await plugin.openSession(baseSpec());
      const ac = new AbortController();
      const t0 = Date.now();
      try {
        const eventsPromise = collectEvents(session.runTurn("abort signal", { signal: ac.signal }));
        await delay(30);
        ac.abort(new DOMException("run paused", "AbortError"));
        const evs = await eventsPromise;
        const elapsed = Date.now() - t0;
        assert.ok(elapsed < 500, `expected immediate abort, took ${elapsed}ms`);
        assert.equal(calls, 1);
        assert.deepEqual(
          evs.find((e) => e.type === "turn_end"),
          { type: "turn_end", stopReason: "cancelled" },
        );
      } finally {
        await session.close();
      }
    }

    // 2. session.cancel("abort") aborts during a 60s mid-stream retry backoff
    {
      let calls = 0;
      const plugin = createLibfxHarnessPlugin({
        streamMaxRetries: 3,
        streamRetryBaseDelayMs: 60_000,
        streamRetryMaxDelayMs: 60_000,
        retryJitterRatio: 0,
        async fetch() {
          calls++;
          return sseResponse(textChunks("drop"), { failAfterChunk: 1 });
        },
      });
      const session = await plugin.openSession(baseSpec());
      const t0 = Date.now();
      try {
        const eventsPromise = collectEvents(session.runTurn("session cancel"));
        await delay(30);
        await session.cancel("abort");
        const evs = await eventsPromise;
        const elapsed = Date.now() - t0;
        assert.ok(elapsed < 500, `expected immediate cancel, took ${elapsed}ms`);
        assert.equal(calls, 1);
        assert.deepEqual(
          evs.find((e) => e.type === "turn_end"),
          { type: "turn_end", stopReason: "cancelled" },
        );
      } finally {
        await session.close();
      }
    }

    // 3. limits.wallMs expires during a 60s mid-stream retry backoff -> stopReason: "wall_limit"
    {
      let calls = 0;
      const plugin = createLibfxHarnessPlugin({
        streamMaxRetries: 3,
        streamRetryBaseDelayMs: 60_000,
        streamRetryMaxDelayMs: 60_000,
        retryJitterRatio: 0,
        async fetch() {
          calls++;
          return sseResponse(textChunks("drop"), { failAfterChunk: 1 });
        },
      });
      const session = await plugin.openSession(baseSpec());
      const t0 = Date.now();
      try {
        const evs = await collectEvents(session.runTurn("wall limit", { limits: { wallMs: 50 } }));
        const elapsed = Date.now() - t0;
        assert.ok(elapsed < 500, `expected wall_limit abort, took ${elapsed}ms`);
        assert.equal(calls, 1);
        assert.deepEqual(
          evs.find((e) => e.type === "turn_end"),
          { type: "turn_end", stopReason: "wall_limit" },
        );
      } finally {
        await session.close();
      }
    }

    // 4. Direct createRetryFetch aborts immediately during pre-header transport backoff
    {
      let calls = 0;
      const rf = createRetryFetch(
        async () => {
          calls++;
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
          });
        },
        { maxRetries: 3, baseDelayMs: 60_000, maxDelayMs: 60_000, jitterRatio: 0 },
      );
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new DOMException("stop", "AbortError")), 30);
      const t0 = Date.now();
      try {
        await assert.rejects(
          () =>
            rf("http://127.0.0.1/v1/chat/completions", {
              method: "POST",
              headers: {},
              signal: ac.signal,
            }),
          (err: unknown) => err instanceof Error && err.name === "AbortError",
        );
        const elapsed = Date.now() - t0;
        assert.ok(elapsed < 500, `expected immediate fetch backoff abort, took ${elapsed}ms`);
        assert.equal(calls, 1);
      } finally {
        clearTimeout(timer);
      }
    }
  });

  it("maps libfx ContextCapacityExceeded and upstream context-window errors to stopReason context_full without retrying", async () => {
    // 1. Real libfx WASM local ContextCapacityExceeded (session exceeds model contextWindow)
    {
      let calls = 0;
      const retries: TransportRetryInfo[] = [];
      const plugin = createLibfxHarnessPlugin({
        maxRetries: 3,
        streamMaxRetries: 3,
        retryBaseDelayMs: 5,
        streamRetryBaseDelayMs: 5,
        onRetry: (info) => retries.push(info),
        async fetch() {
          calls++;
          return sseResponse(textChunks("should never be called"));
        },
      });
      const session = await plugin.openSession(
        baseSpec({
          model: { id: "tiny-context-model", contextWindow: 100, maxOutputTokens: 20 },
          instructions: `sys ${"word ".repeat(300)}`,
          persistence: createInMemoryPersistence(),
        }),
      );
      try {
        const evs = await collectEvents(session.runTurn(`user ${"tok ".repeat(300)}`));
        const end = evs.find((e) => e.type === "turn_end");
        assert.equal(calls, 0, "local ContextCapacityExceeded must not hit network");
        assert.equal(retries.length, 0, "ContextCapacityExceeded must not retry");
        assert.equal(evs.filter((e) => e.type === "provider_wait").length, 0);
        assert.ok(end && end.type === "turn_end");
        assert.equal(
          end.stopReason,
          "context_full",
          `expected stopReason=context_full, got ${JSON.stringify(end)}`,
        );
        assert.ok(end.error?.includes("ContextCapacityExceeded"));
      } finally {
        await session.close();
      }
    }

    // 2. Provider HTTP 400 OpenAI error with code=context_length_exceeded (even with terse message)
    {
      let calls = 0;
      const plugin = createLibfxHarnessPlugin({
        maxRetries: 3,
        streamMaxRetries: 3,
        retryBaseDelayMs: 5,
        async fetch() {
          calls++;
          return new Response(
            JSON.stringify({
              error: {
                code: "context_length_exceeded",
                message: "Request exceeds model limit",
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        },
      });
      const session = await plugin.openSession(baseSpec());
      try {
        const evs = await collectEvents(session.runTurn("too long openai"));
        const end = evs.find((e) => e.type === "turn_end");
        assert.equal(calls, 1, "HTTP 400 context_length_exceeded must not retry");
        assert.equal(evs.filter((e) => e.type === "provider_wait").length, 0);
        assert.ok(end && end.type === "turn_end");
        assert.equal(
          end.stopReason,
          "context_full",
          `expected stopReason=context_full, got ${JSON.stringify(end)}`,
        );
        assert.ok(end.error?.includes("context_length_exceeded"));
      } finally {
        await session.close();
      }
    }

    // 3. Provider HTTP 400 Anthropic "prompt is too long"
    {
      let calls = 0;
      const plugin = createLibfxHarnessPlugin({
        maxRetries: 3,
        streamMaxRetries: 3,
        retryBaseDelayMs: 5,
        async fetch() {
          calls++;
          return new Response(
            JSON.stringify({
              type: "error",
              error: {
                type: "invalid_request_error",
                message: "prompt is too long: 210000 tokens > 200000 maximum",
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        },
      });
      const session = await plugin.openSession(baseSpec());
      try {
        const evs = await collectEvents(session.runTurn("too long anthropic"));
        const end = evs.find((e) => e.type === "turn_end");
        assert.equal(calls, 1);
        assert.ok(end && end.type === "turn_end");
        assert.equal(
          end.stopReason,
          "context_full",
          `expected stopReason=context_full, got ${JSON.stringify(end)}`,
        );
        assert.ok(end.error?.includes("prompt is too long"));
      } finally {
        await session.close();
      }
    }

    // 4. Mid-stream error carrying context_length_exceeded fails fast as context_full (0 stream retries)
    {
      let calls = 0;
      const plugin = createLibfxHarnessPlugin({
        streamMaxRetries: 3,
        streamRetryBaseDelayMs: 5,
        async fetch() {
          calls++;
          return sseResponse(textChunks("partial"), {
            failAfterChunk: 1,
            error: new Error("Your input exceeds the context window of this model."),
          });
        },
      });
      const session = await plugin.openSession(baseSpec());
      try {
        const evs = await collectEvents(session.runTurn("mid-stream context overflow"));
        const end = evs.find((e) => e.type === "turn_end");
        assert.equal(calls, 1, "mid-stream context overflow must not stream-retry");
        assert.equal(evs.filter((e) => e.type === "provider_wait").length, 0);
        assert.ok(end && end.type === "turn_end");
        assert.equal(
          end.stopReason,
          "context_full",
          `expected stopReason=context_full, got ${JSON.stringify(end)}`,
        );
      } finally {
        await session.close();
      }
    }

    // 5. Ordinary non-context HTTP 400 (e.g. invalid max_tokens) MUST still emit stopReason=error
    {
      let calls = 0;
      const plugin = createLibfxHarnessPlugin({
        maxRetries: 2,
        async fetch() {
          calls++;
          return new Response(
            JSON.stringify({
              error: {
                code: "invalid_request_error",
                message: "max_tokens must be <= 4096",
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        },
      });
      const session = await plugin.openSession(baseSpec());
      try {
        const evs = await collectEvents(session.runTurn("bad max_tokens"));
        const end = evs.find((e) => e.type === "turn_end");
        assert.equal(calls, 1);
        assert.ok(end && end.type === "turn_end");
        assert.equal(end.stopReason, "error");
        assert.ok(end.error?.includes("max_tokens must be <= 4096"));
      } finally {
        await session.close();
      }
    }
  });
});
