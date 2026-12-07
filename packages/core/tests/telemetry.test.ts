import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  actionToJsonSchema,
  CORE_ACTIONS,
  type CoreActionHandlers,
  cliCommandPath,
  compileMcpTools,
  createDoorExecutor,
  getCoreAction,
  mcpToolName,
} from "../src/api/index.ts";
import { createGrantFromProfile } from "../src/policy/index.ts";
import {
  buildLogHistogramBuckets,
  clampJobLogMaxBytes,
  computeLogHeadTailBudget,
  computeRetainedUntilMs,
  DEFAULT_LLM_PAYLOAD_BYTES,
  DEFAULT_LOG_RETENTION_DAYS,
  DEFAULT_MAX_JOB_LOG_BYTES,
  DEFAULT_MAX_TOTAL_LLM_BYTES,
  DEFAULT_MAX_TOTAL_LOG_BYTES,
  isSafeLlmHeader,
  isSensitiveJsonKey,
  LlmPayloadCaptureModeSchema,
  LogLevelSchema,
  LogSourceSchema,
  LogStreamSchema,
  MAX_FULL_LLM_PAYLOAD_BYTES,
  ObservabilitySettingsPatchSchema,
  ObservabilitySettingsSchema,
  parseExcludeSpec,
  parseLeadingStepId,
  parseLogQuery,
  pickSafeLlmHeaders,
  resolveObservabilitySettings,
  SAFE_LLM_HEADERS,
  scrubLlmPayload,
  scrubLogText,
  sliceUtf8HeadTail,
  utf8ByteLength,
} from "../src/telemetry/index.ts";

const NOW = Date.parse("2026-12-07T08:00:00Z");

describe("Telemetry constants, enums, head+tail budget & helpers", () => {
  it("validates canonical telemetry enums and exports exact Phase A default constants", () => {
    assert.deepEqual(LogSourceSchema.options, [
      "attempt_log",
      "llm_request",
      "agent_trace",
      "prepare_log",
      "domain_event",
      "system_log",
    ]);
    assert.deepEqual(LogStreamSchema.options, [
      "stdout",
      "stderr",
      "llm",
      "trace",
      "event",
      "audit",
      "system",
    ]);
    assert.deepEqual(LogLevelSchema.options, ["debug", "info", "warn", "error"]);
    assert.deepEqual(LlmPayloadCaptureModeSchema.options, ["metadata_only", "truncated", "full"]);

    assert.equal(DEFAULT_MAX_JOB_LOG_BYTES, 2_097_152);
    assert.equal(DEFAULT_LLM_PAYLOAD_BYTES, 65_536);
    assert.equal(MAX_FULL_LLM_PAYLOAD_BYTES, 1_048_576);
    assert.equal(DEFAULT_LOG_RETENTION_DAYS, 14);
    assert.equal(DEFAULT_MAX_TOTAL_LOG_BYTES, 2_147_483_648);
    assert.equal(DEFAULT_MAX_TOTAL_LLM_BYTES, 1_073_741_824);
    assert.deepEqual(SAFE_LLM_HEADERS, ["x-request-id", "anthropic-request-id", "retry-after"]);
  });

  it("computes exact 75% head + 25% rolling tail byte budgets and retention deadlines", () => {
    const def = computeLogHeadTailBudget();
    assert.equal(def.maxBytes, 2_097_152);
    assert.equal(def.headBytes, 1_572_864); // 1.5 MiB
    assert.equal(def.tailBytes, 524_288); // 512 KiB
    assert.equal(def.headBytes + def.tailBytes, def.maxBytes);

    for (const sz of [100, 1023, 262_144, 4_194_304, 33_554_432]) {
      const b = computeLogHeadTailBudget(sz);
      assert.equal(b.maxBytes, sz);
      assert.equal(b.headBytes + b.tailBytes, sz);
      assert.equal(b.headBytes, Math.floor(sz * 0.75));
    }

    assert.equal(clampJobLogMaxBytes(1024), 262_144);
    assert.equal(clampJobLogMaxBytes(999_999_999), 33_554_432);
    assert.equal(clampJobLogMaxBytes(undefined), DEFAULT_MAX_JOB_LOG_BYTES);

    assert.equal(computeRetainedUntilMs(NOW), NOW + 14 * 86_400_000);
    assert.equal(computeRetainedUntilMs(NOW, 30), NOW + 30 * 86_400_000);
    assert.equal(computeRetainedUntilMs(NOW, 0), NOW + 1 * 86_400_000);
    assert.equal(computeRetainedUntilMs(NOW, 999), NOW + 365 * 86_400_000);
  });

  it("parses leading [step:<id>] prefixes and picks only safe LLM headers", () => {
    assert.equal(parseLeadingStepId("[step:goal_2] CUDA illegal memory\n"), "goal_2");
    assert.equal(parseLeadingStepId("  [step:build] kind=build started\n"), "build");
    assert.equal(parseLeadingStepId("[step:eval:v1.2]"), "eval:v1.2");
    assert.equal(parseLeadingStepId("[step:] empty"), undefined);
    assert.equal(parseLeadingStepId("normal log line"), undefined);
    assert.equal(parseLeadingStepId("prefix [step:late] not leading"), undefined);

    assert.equal(isSafeLlmHeader("X-Request-Id"), true);
    assert.equal(isSafeLlmHeader("anthropic-request-id"), true);
    assert.equal(isSafeLlmHeader("Retry-After"), true);
    assert.equal(isSafeLlmHeader("authorization"), false);
    assert.equal(isSafeLlmHeader("x-api-key"), false);
    assert.equal(isSafeLlmHeader("cookie"), false);

    assert.deepEqual(
      pickSafeLlmHeaders({
        Authorization: "Bearer supersecret",
        "X-API-Key": "secret-key",
        Cookie: "sid=123",
        "X-Request-Id": "req_abc123",
        "Anthropic-Request-Id": "req_ant_99",
        "Retry-After": "12",
      }),
      {
        "x-request-id": "req_abc123",
        "anthropic-request-id": "req_ant_99",
        "retry-after": "12",
      },
    );

    const h = new Headers({
      authorization: "Bearer hidden",
      "retry-after": "5",
    });
    assert.deepEqual(pickSafeLlmHeaders(h), { "retry-after": "5" });
    assert.deepEqual(
      pickSafeLlmHeaders([
        ["x-request-id", "r1"],
        ["set-cookie", "a=1"],
      ]),
      {
        "x-request-id": "r1",
      },
    );
    assert.deepEqual(pickSafeLlmHeaders(null), {});
  });

  it("validates and resolves observability settings with safe defaults", () => {
    const def = ObservabilitySettingsSchema.parse({});
    assert.deepEqual(def, {
      logRetentionDays: 14,
      maxJobLogBytes: 2_097_152,
      maxTotalLogBytes: 2_147_483_648,
      maxTotalLlmBytes: 1_073_741_824,
      captureLlmPayloads: "truncated",
      maxLlmPayloadBytes: 65_536,
    });

    assert.equal(
      ObservabilitySettingsPatchSchema.safeParse({
        logRetentionDays: 30,
        captureLlmPayloads: "full",
        maxLlmPayloadBytes: 131_072,
      }).success,
      true,
    );
    assert.equal(
      ObservabilitySettingsPatchSchema.safeParse({ logRetentionDays: 0 }).success,
      false,
    );
    assert.equal(
      ObservabilitySettingsPatchSchema.safeParse({ maxJobLogBytes: 1024 }).success,
      false,
    );
    assert.equal(
      ObservabilitySettingsPatchSchema.safeParse({ captureLlmPayloads: "everything" }).success,
      false,
    );
    assert.equal(ObservabilitySettingsPatchSchema.safeParse({ unknownField: 1 }).success, false);

    assert.deepEqual(resolveObservabilitySettings({ logRetentionDays: 7 }), {
      ...def,
      logRetentionDays: 7,
    });
    assert.deepEqual(resolveObservabilitySettings(null), def);
  });
});

describe("scrubLogText secret redaction", () => {
  // Assemble synthetic secret fixtures programmatically so tracked files hold zero key-shaped literals.
  const synth = {
    bearer: ["Bearer ", "tok_live_9876543210abcdef"].join(""),
    thm: ["thm_", "git_v2_abcdef1234567890"].join(""),
    hf: ["hf_", "AbCdEfGhIjKlMnOpQrStUvWxYz12345678"].join(""),
    sk: ["sk", "-", "ant-api03-abcdef1234567890xyz"].join(""),
    pk: ["pk", "-", "live_abcdef1234567890"].join(""),
    rk: ["rk", "-", "test_abcdef1234567890"].join(""),
    ghp: ["ghp", "_", "AbCdEfGhIjKlMnOpQrStUv0123456789"].join(""),
    gho: ["gho", "_", "1234567890AbCdEfGhIj"].join(""),
    ghu: ["ghu", "_", "1234567890AbCdEfGhIj"].join(""),
    ghs: ["ghs", "_", "1234567890AbCdEfGhIj"].join(""),
    ghr: ["ghr", "_", "1234567890AbCdEfGhIj"].join(""),
    ghPat: ["github_pat", "_", "11ABCDE_1234567890abcdef"].join(""),
    google: ["AIza", "SyFakeKeyValue0123456789abcdefXYZ"].join(""),
    aws: ["AKIA", "0123456789ABCDEF"].join(""),
    jwt: ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ1c2VyMSJ9", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6y"].join(
      ".",
    ),
    pem: [
      "-----BEGIN ",
      "OPENSSH PRIVATE ",
      "KEY-----\nMIIEFAKEBASE64BODYLINE1\nMIIEFAKEBASE64BODYLINE2\n-----END ",
      "OPENSSH PRIVATE ",
      "KEY-----",
    ].join(""),
    natsSeed: ["SU", "A".repeat(54)].join(""),
    urlCred: ["https://deployuser", ":", "s3cr3tP4ss", "@git.example.com/org/repo.git"].join(""),
  };

  it("redacts every required secret pattern without leaking fragments", () => {
    const cases: readonly [string, string, string][] = [
      ["Bearer token", `Authorization: ${synth.bearer}`, "tok_live_9876543210abcdef"],
      ["thm_* token", `wire token=${synth.thm} done`, synth.thm],
      ["hf_* token", `HF_TOKEN=${synth.hf}`, synth.hf],
      ["sk-* key", `key=${synth.sk}`, synth.sk],
      ["pk-* key", `key=${synth.pk}`, synth.pk],
      ["rk-* key", `key=${synth.rk}`, synth.rk],
      ["ghp_ token", `tok=${synth.ghp}`, synth.ghp],
      ["gho_ token", `tok=${synth.gho}`, synth.gho],
      ["ghu_ token", `tok=${synth.ghu}`, synth.ghu],
      ["ghs_ token", `tok=${synth.ghs}`, synth.ghs],
      ["ghr_ token", `tok=${synth.ghr}`, synth.ghr],
      ["github_pat_* token", `tok=${synth.ghPat}`, synth.ghPat],
      ["AIza* Google key", `google=${synth.google}`, synth.google],
      ["AKIA* AWS key", `aws=${synth.aws}`, synth.aws],
      ["JWT", `jwt=${synth.jwt}`, "eyJhbGciOiJIUzI1NiJ9"],
      ["PEM private key", `loaded:\n${synth.pem}\nok`, "MIIEFAKEBASE64BODYLINE1"],
      ["NATS NKey seed", `seed=${synth.natsSeed}`, synth.natsSeed],
      ["URL userinfo", `git fetch ${synth.urlCred}`, "s3cr3tP4ss"],
    ];

    for (const [label, input, leaked] of cases) {
      const scrubbed = scrubLogText(input);
      assert.equal(scrubbed.includes(leaked), false, `${label} leaked secret in: ${scrubbed}`);
      assert.equal(
        scrubbed.includes("[REDACTED]"),
        true,
        `${label} missing [REDACTED]: ${scrubbed}`,
      );
      // Idempotency invariant
      assert.equal(scrubLogText(scrubbed), scrubbed, `${label} scrub must be idempotent`);
    }

    // URL scrubbing keeps scheme, host, and path readable
    assert.equal(
      scrubLogText(`git fetch ${synth.urlCred}`),
      "git fetch https://[REDACTED]@git.example.com/org/repo.git",
    );
  });

  it("scrubs auth/cookie header lines and JSON headers while leaving normal logs untouched", () => {
    const httpDump = [
      "POST /v1/messages HTTP/1.1",
      "x-api-key: raw-secret-header-value",
      "Cookie: session=abc987; csrf=def456",
      "Authorization: Basic dXNlcjpwYXNz",
      "x-request-id: req_safe_123",
    ].join("\n");
    const scrubbedDump = scrubLogText(httpDump);
    assert.equal(scrubbedDump.includes("raw-secret-header-value"), false);
    assert.equal(scrubbedDump.includes("session=abc987"), false);
    assert.equal(scrubbedDump.includes("dXNlcjpwYXNz"), false);
    assert.equal(scrubbedDump.includes("x-request-id: req_safe_123"), true);

    const jsonLine = '{"x-api-key": "inline-secret-val", "ok": true}';
    const scrubbedJson = scrubLogText(jsonLine);
    assert.equal(scrubbedJson, '{"x-api-key": "[REDACTED]", "ok": true}');

    const benign =
      "[step:goal_2] ssh://git@github.com/org/repo.git git@github.com:org/repo.git tokens=1540 exit 134";
    assert.equal(scrubLogText(benign), benign);
  });
});

describe("scrubLlmPayload recursive redaction, image omission & head+tail slicing", () => {
  it("strips auth headers, redacts sensitive keys & nested secrets, preserves token metrics", () => {
    const fakeSk = ["sk", "-", "secretkey1234567890abcd"].join("");
    const res = scrubLlmPayload({
      model: "claude-sonnet-4-5",
      max_tokens: 4096,
      total_tokens: 1540,
      input_tokens: 1200,
      cache_read_input_tokens: 800,
      session_id: "sess-1",
      headers: {
        Authorization: `Bearer ${fakeSk}`,
        "x-api-key": "top-secret-key",
        Cookie: "sid=xyz",
        "x-custom-secret": "should-be-dropped",
        "X-Request-Id": "req_42",
        "Anthropic-Request-Id": "ant_99",
      },
      requestHeaders: {
        authorization: "Basic secret",
      },
      params: {
        api_key: "secret-1",
        apiKey: "secret-2",
        access_token: "secret-3",
        refresh_token: "secret-4",
        password: "secret-5",
        secret: "secret-6",
        authorization: "secret-7",
        cookie: "secret-8",
        "x-api-key": "secret-9",
        temperature: 0.2,
      },
      messages: [
        { role: "user", content: `Use key ${fakeSk} against https://bot:pw123@git.example.com/a` },
      ],
    });

    assert.equal(res.truncated, false);
    assert.ok(res.bytes > 0);
    assert.ok(res.body !== null);

    // Safe headers preserved; auth headers stripped completely
    assert.deepEqual(res.body.headers, {
      "x-request-id": "req_42",
      "anthropic-request-id": "ant_99",
    });
    assert.equal("requestHeaders" in res.body, false);

    // Token counters and model metadata preserved
    assert.equal(res.body.model, "claude-sonnet-4-5");
    assert.equal(res.body.max_tokens, 4096);
    assert.equal(res.body.total_tokens, 1540);
    assert.equal(res.body.input_tokens, 1200);
    assert.equal(res.body.cache_read_input_tokens, 800);
    assert.equal(res.body.session_id, "sess-1");

    // Sensitive JSON keys replaced with [REDACTED]
    const params = res.body.params as Record<string, unknown>;
    for (const k of [
      "api_key",
      "apiKey",
      "access_token",
      "refresh_token",
      "password",
      "secret",
      "authorization",
      "cookie",
      "x-api-key",
    ]) {
      assert.equal(params[k], "[REDACTED]", `expected ${k} redacted`);
    }
    assert.equal(params.temperature, 0.2);

    // Nested string leaves scrubbed via scrubLogText
    const msgs = res.body.messages as { role: string; content: string }[];
    assert.equal(msgs[0]?.content.includes(fakeSk), false);
    assert.equal(msgs[0]?.content.includes("pw123"), false);
    assert.equal(msgs[0]?.content.includes("[REDACTED]"), true);

    assert.equal(isSensitiveJsonKey("max_tokens"), false);
    assert.equal(isSensitiveJsonKey("total_tokens"), false);
    assert.equal(isSensitiveJsonKey("apiKey"), true);
    assert.equal(isSensitiveJsonKey("x-api-key"), true);
  });

  it("omits base64 image_url, Anthropic image.source.data, and Gemini inline_data with exact decoded byte counts", () => {
    // 12 raw bytes -> 16 base64 chars ("AQIDBAUGBwgJCgsM")
    const b64Twelve = "AQIDBAUGBwgJCgsM";
    // 10 raw bytes -> 16 base64 chars with "==" padding ("AQIDBAUGBwgJCg==")
    const b64Ten = "AQIDBAUGBwgJCg==";

    const res = scrubLlmPayload({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Inspect this screenshot" },
            {
              type: "image_url",
              image_url: { url: `data:image/png;base64,${b64Twelve}` },
            },
            {
              type: "input_image",
              image_url: `data:image/jpeg;base64,${b64Ten}`,
            },
            {
              type: "image",
              source: {
                type: "base64",
                media_type: "image/png",
                data: b64Twelve,
              },
            },
            {
              inline_data: {
                mime_type: "image/webp",
                data: b64Ten,
              },
            },
          ],
        },
      ],
    });

    assert.ok(res.body);
    const blocks = (res.body.messages as { content: Record<string, unknown>[] }[])[0]?.content;
    assert.ok(blocks);
    assert.equal(blocks[0]?.text, "Inspect this screenshot");
    assert.equal(
      (blocks[1]?.image_url as { url?: string } | undefined)?.url,
      "[image omitted: 12 bytes]",
    );
    assert.equal(blocks[2]?.image_url, "[image omitted: 10 bytes]");
    assert.equal(
      (blocks[3]?.source as { data?: string } | undefined)?.data,
      "[image omitted: 12 bytes]",
    );
    assert.equal(
      (blocks[4]?.inline_data as { data?: string } | undefined)?.data,
      "[image omitted: 10 bytes]",
    );
  });

  it("enforces metadata_only, 64 KiB truncated head+tail slicing, and 1 MiB full ceiling", () => {
    const messages = Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `MSG_${String(i).padStart(2, "0")}: ${"x".repeat(5_500)}`,
    }));
    const bigReq = {
      system: "SYSTEM_PROMPT_MARKER: You are an optimization engineer.",
      tools: Array.from({ length: 8 }, (_, i) => ({
        type: "function",
        function: {
          name: `tool_${i}`,
          description: "d".repeat(500),
          parameters: { type: "object", properties: { arg: { type: "string" } } },
        },
      })),
      messages,
    };

    // 1. metadata_only -> body: null, preserves exact pre-truncation bytes
    const metaOnly = scrubLlmPayload(bigReq, { mode: "metadata_only" });
    assert.equal(metaOnly.body, null);
    assert.equal(metaOnly.truncated, false);
    assert.ok(metaOnly.bytes > 200_000);

    // 2. truncated (64 KiB default) -> head + omission marker + tail preserved within 64 KiB
    const trunc = scrubLlmPayload(bigReq, { mode: "truncated" });
    assert.equal(trunc.truncated, true);
    assert.equal(trunc.bytes, metaOnly.bytes);
    assert.ok(trunc.body !== null);
    const truncSerialized = JSON.stringify(trunc.body);
    assert.ok(
      utf8ByteLength(truncSerialized) <= DEFAULT_LLM_PAYLOAD_BYTES,
      `expected <= ${DEFAULT_LLM_PAYLOAD_BYTES}, got ${utf8ByteLength(truncSerialized)}`,
    );
    assert.equal(truncSerialized.includes("SYSTEM_PROMPT_MARKER"), true);
    assert.equal(truncSerialized.includes("MSG_00"), true);
    assert.equal(truncSerialized.includes("MSG_39"), true);
    assert.equal(truncSerialized.includes("messages omitted"), true);

    // 3. full -> keeps 220 KiB payload intact without truncation
    const fullOk = scrubLlmPayload(bigReq, { mode: "full" });
    assert.equal(fullOk.truncated, false);
    assert.ok(fullOk.body !== null);
    assert.equal((fullOk.body.messages as unknown[]).length, 40);

    // 4. full -> hard 1 MiB ceiling caps oversized 1.3 MiB response text
    const hugeResp = {
      text: `HEAD_TOKEN_${"a".repeat(1_300_000)}_TAIL_TOKEN`,
      reasoning: "short",
    };
    const fullCapped = scrubLlmPayload(hugeResp, { mode: "full" });
    assert.equal(fullCapped.truncated, true);
    assert.ok(fullCapped.bytes > MAX_FULL_LLM_PAYLOAD_BYTES);
    assert.ok(fullCapped.body !== null);
    const fullCappedJson = JSON.stringify(fullCapped.body);
    assert.ok(utf8ByteLength(fullCappedJson) <= MAX_FULL_LLM_PAYLOAD_BYTES);
    assert.equal(fullCappedJson.includes("HEAD_TOKEN_"), true);
    assert.equal(fullCappedJson.includes("_TAIL_TOKEN"), true);

    // 5. null/undefined & circular references & multibyte UTF-8 safety
    assert.deepEqual(scrubLlmPayload(null), { body: null, bytes: 0, truncated: false });
    assert.deepEqual(scrubLlmPayload(undefined), { body: null, bytes: 0, truncated: false });
    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;
    const cycRes = scrubLlmPayload(cyclic);
    assert.equal((cycRes.body as Record<string, unknown>).self, "[circular]");

    const emojiStr = "🚀".repeat(500);
    const slicedEmoji = sliceUtf8HeadTail(emojiStr, 128);
    assert.ok(utf8ByteLength(slicedEmoji) <= 128);
    assert.equal(slicedEmoji.includes("\uFFFD"), false);
  });
});

describe("parseLogQuery & buildLogHistogramBuckets", () => {
  it("parses quoted values, key:value chips, -key:value exclusions, and free-text terms safely", () => {
    const parsed = parseLogQuery(
      'attempt:189575d6 source:llm_request step:"goal 2" -stream:stdout -model:"gpt-4o mini" "CUDA illegal memory" -heartbeat https://api.example.com/v1 std::runtime_error 12:34:56 --verbose',
    );

    assert.deepEqual(parsed.include, [
      { key: "attemptId", rawKey: "attempt", value: "189575d6", negated: false },
      { key: "source", rawKey: "source", value: "llm_request", negated: false },
      { key: "stepId", rawKey: "step", value: "goal 2", negated: false },
    ]);
    assert.deepEqual(parsed.exclude, [
      { key: "stream", rawKey: "stream", value: "stdout", negated: true },
      { key: "modelId", rawKey: "model", value: "gpt-4o mini", negated: true },
    ]);
    assert.equal(parsed.chips.length, 5);
    assert.deepEqual(parsed.terms, [
      "CUDA illegal memory",
      "https://api.example.com/v1",
      "std::runtime_error",
      "12:34:56",
      "--verbose",
    ]);
    assert.deepEqual(parsed.excludedTerms, ["heartbeat"]);
    assert.equal(
      parsed.freeText,
      "CUDA illegal memory https://api.example.com/v1 std::runtime_error 12:34:56 --verbose",
    );

    // Negative quoted phrase & NUL stripping
    const negPhrase = parseLogQuery('-"health check"\0 ok');
    assert.deepEqual(negPhrase.excludedTerms, ["health check"]);
    assert.deepEqual(negPhrase.terms, ["ok"]);

    // parseExcludeSpec helper
    assert.deepEqual(parseExcludeSpec("stream:stdout"), {
      key: "stream",
      rawKey: "stream",
      value: "stdout",
    });
    assert.deepEqual(parseExcludeSpec("run:run_1"), {
      key: "runId",
      rawKey: "run",
      value: "run_1",
    });
    assert.equal(parseExcludeSpec("bad"), null);
    assert.equal(parseExcludeSpec(":empty"), null);
  });

  it("builds contiguous integer histogram buckets with exact tone counts", () => {
    const fromMs = 1_700_000_000_000;
    const toMs = fromMs + 240_000; // 240s -> 24 buckets of 10s
    const buckets = buildLogHistogramBuckets(
      [
        { atMs: fromMs, level: "info", stream: "stdout", count: 3 },
        { atMs: fromMs + 5_000, level: "warn", stream: "stdout", count: 2 },
        { atMs: fromMs + 15_000, level: "info", stream: "stderr", count: 4 },
        { atMs: toMs, level: "error", stream: "llm", count: 1 },
        { atMs: fromMs - 1, level: "error", count: 9 }, // out of range
        { atMs: toMs + 1, level: "error", count: 9 }, // out of range
        { atMs: fromMs + 1_000, level: "info", count: 0 }, // zero weight skipped
      ],
      { fromMs, toMs, buckets: 24 },
    );

    assert.equal(buckets.length, 24);
    assert.equal(buckets[0]?.startMs, fromMs);
    assert.equal(buckets[23]?.endMs, toMs);
    for (let i = 0; i < buckets.length - 1; i += 1) {
      assert.equal(buckets[i]?.endMs, buckets[i + 1]?.startMs);
    }

    assert.deepEqual(buckets[0], {
      startMs: fromMs,
      endMs: fromMs + 10_000,
      total: 5,
      normal: 3,
      warn: 2,
      error: 0,
    });
    assert.deepEqual(buckets[1], {
      startMs: fromMs + 10_000,
      endMs: fromMs + 20_000,
      total: 4,
      normal: 0,
      warn: 0,
      error: 4,
    });
    assert.deepEqual(buckets[23], {
      startMs: fromMs + 230_000,
      endMs: toMs,
      total: 1,
      normal: 0,
      warn: 0,
      error: 1,
    });

    const total = buckets.reduce((acc, b) => acc + b.total, 0);
    assert.equal(total, 10);

    // Degenerate zero-span window stays valid with positive bucket widths
    const degen = buildLogHistogramBuckets([{ atMs: fromMs, level: "info" }], {
      fromMs,
      toMs: fromMs,
      buckets: 6,
    });
    assert.equal(degen.length, 6);
    assert.ok(degen.every((b) => b.endMs > b.startMs));
  });
});

describe("Phase A CORE_ACTIONS (60 -> 66) & deferScopeToHandler / observability settings", () => {
  it("registers all 6 Phase A telemetry actions with exact routes, CLI paths, MCP readOnly & deferScopeToHandler", () => {
    assert.equal(CORE_ACTIONS.length, 66);

    const expected: readonly {
      name:
        | "logs.query"
        | "logs.facets"
        | "logs.context"
        | "attempts.logs"
        | "llm_requests.list"
        | "llm_requests.get";
      method: "GET";
      path: string;
      cliPath: string;
      mcpName: string;
    }[] = [
      {
        name: "logs.query",
        method: "GET",
        path: "/v1/logs",
        cliPath: "thermite logs query",
        mcpName: "logs_query",
      },
      {
        name: "logs.facets",
        method: "GET",
        path: "/v1/logs/facets",
        cliPath: "thermite logs facets",
        mcpName: "logs_facets",
      },
      {
        name: "logs.context",
        method: "GET",
        path: "/v1/logs/:entryId/context",
        cliPath: "thermite logs context",
        mcpName: "logs_context",
      },
      {
        name: "attempts.logs",
        method: "GET",
        path: "/v1/runs/:runId/attempts/:attemptId/logs",
        cliPath: "thermite attempts logs",
        mcpName: "attempts_logs",
      },
      {
        name: "llm_requests.list",
        method: "GET",
        path: "/v1/llm-requests",
        cliPath: "thermite llm-requests list",
        mcpName: "llm_requests_list",
      },
      {
        name: "llm_requests.get",
        method: "GET",
        path: "/v1/llm-requests/:requestId",
        cliPath: "thermite llm-requests get",
        mcpName: "llm_requests_get",
      },
    ];

    for (const exp of expected) {
      const def = getCoreAction(exp.name);
      assert.equal(def.http.method, exp.method);
      assert.equal(def.http.path, exp.path);
      assert.equal(def.capability, "runs:read");
      assert.equal(def.deferScopeToHandler, true);
      assert.equal(def.idempotent, true);
      assert.equal(def.mcp?.readOnly, true);
      assert.equal(cliCommandPath(def), exp.cliPath);
      assert.equal(mcpToolName(def), exp.mcpName);
      const schema = actionToJsonSchema(def);
      assert.equal(schema.type, "object");
    }

    // events.list also defers scope to handler per Phase A hardening
    assert.equal(getCoreAction("events.list").deferScopeToHandler, true);
  });

  it("validates Phase A action input defaults/bounds and settings.update observability schema", () => {
    const qDef = getCoreAction("logs.query");
    const qParsed = qDef.input.parse({});
    assert.equal(qParsed.order, "desc");
    assert.equal(qParsed.limit, 100);
    assert.equal(qParsed.includeHistogram, false);
    assert.equal(qParsed.buckets, 24);
    assert.equal(qDef.input.safeParse({ exclude: ["stream:stdout", "level:debug"] }).success, true);
    assert.equal(qDef.input.safeParse({ exclude: ["bad_no_colon"] }).success, false);
    assert.equal(qDef.input.safeParse({ limit: 501 }).success, false);
    assert.equal(qDef.input.safeParse({ buckets: 5 }).success, false);

    const fDef = getCoreAction("logs.facets");
    const fParsed = fDef.input.parse({});
    assert.equal(fParsed.buckets, 24);
    assert.equal(fParsed.topN, 12);

    const cDef = getCoreAction("logs.context");
    const cParsed = cDef.input.parse({ entryId: "chunk:1:0" });
    assert.equal(cParsed.before, 20);
    assert.equal(cParsed.after, 20);
    assert.equal(cDef.input.safeParse({ entryId: "" }).success, false);

    const alDef = getCoreAction("attempts.logs");
    const alParsed = alDef.input.parse({ runId: "run-1", attemptId: "att-1" });
    assert.equal(alParsed.includeAgentTrace, false);
    assert.equal(alParsed.limit, 200);
    assert.equal(
      alDef.input.safeParse({ runId: "run-1", attemptId: "att-1", stream: "llm" }).success,
      false,
    );

    const lrListDef = getCoreAction("llm_requests.list");
    const lrParsed = lrListDef.input.parse({});
    assert.equal(lrParsed.errorsOnly, false);
    assert.equal(lrParsed.limit, 50);
    assert.equal(lrListDef.input.safeParse({ httpStatus: 99 }).success, false);
    assert.equal(lrListDef.input.safeParse({ httpStatus: 429 }).success, true);

    const lrGetDef = getCoreAction("llm_requests.get");
    assert.equal(lrGetDef.input.safeParse({ requestId: "req-1" }).success, true);
    assert.equal(lrGetDef.input.safeParse({ requestId: "" }).success, false);

    // settings.update validates observability section while still accepting other sections
    const setDef = getCoreAction("settings.update");
    assert.equal(
      setDef.input.safeParse({
        patch: {
          theme: { preset: "magnesium" },
          observability: {
            logRetentionDays: 21,
            maxJobLogBytes: 4_194_304,
            maxTotalLogBytes: 4_294_967_296,
            maxTotalLlmBytes: 2_147_483_648,
            captureLlmPayloads: "truncated",
            maxLlmPayloadBytes: 65_536,
          },
        },
      }).success,
      true,
    );
    assert.equal(
      setDef.input.safeParse({
        patch: { observability: { logRetentionDays: -1 } },
      }).success,
      false,
    );
    assert.equal(
      setDef.input.safeParse({
        patch: { observability: { captureLlmPayloads: "raw" } },
      }).success,
      false,
    );
  });

  it("enforces PolicyGrant deferScopeToHandler and blocks run_worker/run_advisor across all 6 actions", async () => {
    const campaignViewer = createGrantFromProfile({
      id: "g-camp-viewer",
      label: "Campaign Viewer",
      profile: "viewer",
      grantedBy: "owner-1",
      scope: { campaignIds: ["camp-1"] },
    });
    const runViewer = createGrantFromProfile({
      id: "g-run-viewer",
      label: "Run Viewer",
      profile: "viewer",
      grantedBy: "owner-1",
      scope: { runIds: ["run-1"] },
    });
    const owner = createGrantFromProfile({
      id: "g-owner",
      label: "Owner",
      profile: "owner",
      grantedBy: "owner-1",
    });

    // MCP excludes internal principals unconditionally and includes telemetry tools for viewer
    assert.deepEqual(compileMcpTools(CORE_ACTIONS, owner, NOW, { callerKind: "run_worker" }), []);
    assert.deepEqual(compileMcpTools(CORE_ACTIONS, owner, NOW, { callerKind: "run_advisor" }), []);
    const viewerTools = new Set(
      compileMcpTools(CORE_ACTIONS, campaignViewer, NOW).map((t) => t.name),
    );
    for (const tool of [
      "logs_query",
      "logs_facets",
      "logs_context",
      "attempts_logs",
      "llm_requests_list",
      "llm_requests_get",
    ]) {
      assert.equal(viewerTools.has(tool), true, `viewer should see ${tool}`);
    }

    const handlers: CoreActionHandlers = {
      "attempts.logs": (i) => ({
        runId: i.runId,
        attemptId: i.attemptId,
        streams: [],
        entries: [],
        nextCursor: null,
        retentionDays: 14,
        maxJobLogBytes: 2_097_152,
      }),
      "events.list": () => ({ events: [] }),
      "logs.query": () => ({
        entries: [],
        nextCursor: null,
        retentionDays: 14,
        maxJobLogBytes: 2_097_152,
        backend: "pg",
      }),
    };
    const door = createDoorExecutor({ handlers });

    // Campaign-only grant reaches attempts.logs / events.list / logs.query handler (no premature 403)
    const attRes = await door.execute(
      "attempts.logs",
      { runId: "run-1", attemptId: "att-1" },
      { principalId: "viewer-1", grant: campaignViewer, nowMs: NOW },
    );
    assert.equal(attRes.runId, "run-1");

    const evRes = await door.execute(
      "events.list",
      { runId: "run-1" },
      { principalId: "viewer-1", grant: campaignViewer, nowMs: NOW },
    );
    assert.deepEqual(evRes.events, []);

    const lqRes = await door.execute(
      "logs.query",
      {},
      { principalId: "viewer-1", grant: runViewer, nowMs: NOW },
    );
    assert.equal(lqRes.backend, "pg");

    // Explicit out-of-scope runId is still rejected at Door
    await assert.rejects(
      () =>
        door.execute(
          "attempts.logs",
          { runId: "run-other", attemptId: "att-1" },
          { principalId: "viewer-1", grant: runViewer, nowMs: NOW },
        ),
      /out of scope/i,
    );

    // Internal principals are unconditionally blocked (403 FORBIDDEN)
    await assert.rejects(
      () =>
        door.execute(
          "logs.query",
          {},
          { principalId: "worker-1", grant: owner, callerKind: "run_worker", nowMs: NOW },
        ),
      /excluded from the Door/i,
    );
  });
});
