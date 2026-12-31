import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { THERMITE_VERSION } from "@thermite/core";
import { createDoorExecutor } from "@thermite/core/api";
import type { PolicyGrant } from "@thermite/core/policy";
import {
  formatOpenCodeGoUserAgent,
  formatOpenCodeSessionId,
  OPENCODE_GO_DEFAULT_BASE_URL,
  OPENCODE_GO_MODELS_URL,
  OPENCODE_GO_SESSION_HEADER,
} from "@thermite/core/providers";
import {
  buildThermyModelListEntry,
  buildThermyProviderBaseUrl,
  createFxbotInProcessBackend,
  createThermyDoorBridge,
  createThermyLlmFetch,
  extractAndStripThermySessionMarker,
  formatThermySessionMarker,
  resolveProviderBaseUrl,
} from "../src/plugins/thermy/src/index.ts";
import {
  createProviderStore,
  getProviderCatalogEntry,
  listProviderModels,
  type ProviderRecord,
  type ProviderStore,
  parseModels,
  testProviderConnection,
} from "../src/providers/index.ts";
import { migrateControlDb } from "../src/record/index.ts";
import { createSecretsStore, type SecretsStore } from "../src/secrets.ts";
import type { LlmExchangeStore } from "../src/telemetry/llm-store.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const EXPECTED_USER_AGENT = formatOpenCodeGoUserAgent(THERMITE_VERSION);

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("OpenCode Go catalog, model discovery, and Thermy bridge", () => {
  it("exposes opencode-go in the bundled provider catalog and seals credentials in ProviderStore", async () => {
    const entry = getProviderCatalogEntry("opencode-go");
    assert.ok(entry, 'expected "opencode-go" catalog entry');
    assert.equal(entry.name, "OpenCode Go");
    assert.equal(entry.group, "key");
    assert.equal(entry.connect, "key");
    assert.equal(entry.authKind, "api_key");
    assert.equal(entry.apiShape, "openai_chat");
    assert.equal(entry.baseUrl, OPENCODE_GO_DEFAULT_BASE_URL);
    assert.equal(entry.keyPage, "https://opencode.ai/console");
    assert.deepEqual(entry.steps, [
      "Sign in, and subscribe to Go.",
      "Open API Keys, and choose Create API Key.",
    ]);
    assert.equal(entry.docs, "https://opencode.ai/docs/console/go/");
    assert.equal(entry.modelsDev, "opencode-go");
    assert.ok((entry.defaultModels?.length ?? 0) > 0);

    const dir = await mkdtemp(join(tmpdir(), "thermite-opencode-go-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const secrets = await createSecretsStore(sql, join(dir, "secret.key"));
      const store = createProviderStore(sql, secrets);
      const saved = await store.connectProvider({
        id: "oc-go-main",
        kind: "opencode-go",
        apiKey: "test-opencode-go-key-1",
      });
      assert.equal(saved.kind, "opencode-go");
      assert.equal(saved.authKind, "api_key");
      assert.equal(saved.apiShape, "openai_chat");
      assert.equal(saved.baseUrl, OPENCODE_GO_DEFAULT_BASE_URL);
      assert.equal(saved.hasSecret, true);
      assert.deepEqual(await store.resolveCredentials("oc-go-main"), {
        apiKey: "test-opencode-go-key-1",
      });
    } finally {
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rewrites opencode-go model probes strictly for kind=opencode-go, handles anthropic/custom mirrors, and parses reasoning/context metadata", async () => {
    const sampleCatalog = {
      object: "list",
      data: [
        {
          id: "deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash",
          type: "chat",
          limit: { context: 1_000_000, output: 384_000 },
          capabilities: { reasoning: { supported: true, effort: ["low", "high", "max"] } },
        },
        {
          id: "mimo-v2.6-flash",
          name: "MiMo V2.6 Flash",
          type: "chat",
          limit: { context: 1_048_576 },
          capabilities: { reasoning: { supported: false } },
        },
        {
          id: "text-embedding-3-small",
          type: "embedding",
          limit: { context: 8192 },
        },
      ],
    };

    const seenUrls: string[] = [];
    const seenHeaders: Headers[] = [];
    const recordingFetch: typeof fetch = async (url, init) => {
      seenUrls.push(String(url));
      seenHeaders.push(new Headers(init?.headers));
      return jsonRes(sampleCatalog);
    };

    // 1. Native opencode-go (openai_chat) probes /inference/go/v1/models with honest UA
    const nativeProbe = await testProviderConnection(
      {
        kind: "opencode-go",
        authKind: "api_key",
        apiShape: "openai_chat",
        apiKey: "test-go-key",
      },
      { fetch: recordingFetch },
    );
    assert.equal(nativeProbe.ok, true);
    assert.equal(seenUrls[0], OPENCODE_GO_MODELS_URL);
    assert.equal(seenHeaders[0]?.get("authorization"), "Bearer test-go-key");
    assert.equal(seenHeaders[0]?.get("user-agent"), EXPECTED_USER_AGENT);
    assert.deepEqual(nativeProbe.models, [
      {
        id: "deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
        contextWindow: 1_000_000,
        supportedEfforts: ["low", "high", "max"],
        supportsReasoning: true,
      },
      {
        id: "mimo-v2.6-flash",
        name: "MiMo V2.6 Flash",
        contextWindow: 1_048_576,
        supportsReasoning: false,
      },
    ]);

    // 2. Native opencode-go with anthropic_messages keeps openCodeModelsUrl ahead of /v1/models
    await listProviderModels(
      {
        kind: "opencode-go",
        authKind: "api_key",
        apiShape: "anthropic_messages",
        baseUrl: "https://opencode.ai/inference/go/anthropic",
        apiKey: "test-go-anth-key",
      },
      { fetch: recordingFetch },
    );
    assert.equal(seenUrls[1], OPENCODE_GO_MODELS_URL);
    assert.equal(seenHeaders[1]?.get("x-api-key"), "test-go-anth-key");
    assert.equal(seenHeaders[1]?.get("anthropic-version"), "2023-06-01");
    assert.equal(seenHeaders[1]?.get("user-agent"), EXPECTED_USER_AGENT);

    // 3. Native opencode-go edited to a custom mirror/proxy URL does NOT redirect back to opencode.ai
    await listProviderModels(
      {
        kind: "opencode-go",
        authKind: "api_key",
        apiShape: "openai_chat",
        baseUrl: "https://proxy.example.com/v1",
        apiKey: "test-proxy-key",
      },
      { fetch: recordingFetch },
    );
    assert.equal(seenUrls[2], "https://proxy.example.com/v1/models");
    assert.equal(seenHeaders[2]?.get("user-agent"), EXPECTED_USER_AGENT);

    // 4. local-openai pointed directly at OpenCode Go URL is NOT hijacked (strict kind isolation)
    await listProviderModels(
      {
        kind: "local-openai",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: OPENCODE_GO_DEFAULT_BASE_URL,
        apiKey: "test-custom-key",
      },
      { fetch: recordingFetch },
    );
    assert.equal(seenUrls[3], `${OPENCODE_GO_DEFAULT_BASE_URL}/models`);
    assert.equal(seenHeaders[3]?.get("user-agent"), null);

    // 5. Respects caller-provided User-Agent regardless of casing
    await listProviderModels(
      {
        kind: "opencode-go",
        authKind: "api_key",
        apiShape: "openai_chat",
        apiKey: "test-go-key",
        headers: { "User-Agent": "custom-client/9.9" },
      },
      { fetch: recordingFetch },
    );
    assert.equal(seenUrls[4], OPENCODE_GO_MODELS_URL);
    assert.equal(seenHeaders[4]?.get("user-agent"), "custom-client/9.9");

    // 6. parseModels handles limit.context, boolean capabilities.reasoning, reasoning.supported_efforts, and reasoning_options
    const parsed = parseModels({
      data: [
        { id: "primary-ctx", context_window: 128_000, limit: { context: 64_000 } },
        { id: "limit-ctx", limit: { context: 256_000 } },
        { id: "cap-bool-true", capabilities: { reasoning: true } },
        { id: "cap-bool-false", capabilities: { reasoning: false } },
        {
          id: "reasoning-obj-efforts",
          reasoning: { supported_efforts: ["low", "medium", "high"] },
        },
        {
          id: "reasoning-options-efforts",
          reasoning_options: ["low", "high", "max"],
        },
      ],
    });
    assert.equal(parsed[0]?.contextWindow, 128_000);
    assert.equal(parsed[1]?.contextWindow, 256_000);
    assert.equal(parsed[2]?.supportsReasoning, true);
    assert.equal(parsed[3]?.supportsReasoning, false);
    assert.deepEqual(parsed[4]?.supportedEfforts, ["low", "medium", "high"]);
    assert.equal(parsed[4]?.supportsReasoning, true);
    assert.deepEqual(parsed[5]?.supportedEfforts, ["low", "high", "max"]);
    assert.equal(parsed[5]?.supportsReasoning, true);
  });

  it("surfaces cachedModel.supportedEfforts in buildThermyModelListEntry with family fallback", () => {
    const prov: ProviderRecord = {
      id: "prov_go",
      kind: "opencode-go",
      name: "OpenCode Go",
      authKind: "api_key",
      apiShape: "openai_chat",
      baseUrl: OPENCODE_GO_DEFAULT_BASE_URL,
      headers: {},
      config: {},
      enabled: true,
      hasSecret: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const fromCached = buildThermyModelListEntry(prov, "deepseek-v4.1-flash", {
      id: "deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      contextWindow: 1_000_000,
      supportedEfforts: ["default", "off", "low", "high", "max"],
      supportsReasoning: true,
    });
    assert.equal(fromCached.context_window, 1_000_000);
    assert.deepEqual(fromCached.reasoning, {
      supported_efforts: ["none", "low", "high", "max"],
    });

    const explicitlyNonReasoning = buildThermyModelListEntry(prov, "gpt-5", {
      id: "gpt-5",
      supportsReasoning: false,
      supportedEfforts: ["low", "high"],
    });
    assert.equal("reasoning" in explicitlyNonReasoning, false);

    const fromFamilyFallback = buildThermyModelListEntry(prov, "claude-sonnet-4-5", {
      id: "claude-sonnet-4-5",
    });
    assert.ok(
      Array.isArray(
        (fromFamilyFallback.reasoning as { supported_efforts?: unknown } | undefined)
          ?.supported_efforts,
      ),
      "expected family supportedEfforts fallback when cachedModel omits supportedEfforts",
    );
  });

  it("isolates opencode-go in Thermy llm-bridge across openai_chat, anthropic_messages, openai_responses, and per-request fallback sessions", async () => {
    const publicIp = "203.0.113.10";
    const mkProvider = (
      id: string,
      kind: string,
      baseUrl: string | null,
      authKind: ProviderRecord["authKind"] = "api_key",
      apiShape: ProviderRecord["apiShape"] = "openai_chat",
      headers: Record<string, string> = {},
    ): ProviderRecord => ({
      id,
      kind,
      name: id,
      authKind,
      apiShape,
      baseUrl,
      headers,
      config: { defaultModel: "deepseek-v4.1-flash" },
      enabled: true,
      hasSecret: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    const provGoDefault = mkProvider("prov_go", "opencode-go", null);
    assert.equal(resolveProviderBaseUrl(provGoDefault), OPENCODE_GO_DEFAULT_BASE_URL);

    const providers = new Map<string, ProviderRecord>([
      ["prov_go", provGoDefault],
      [
        "prov_local_go",
        mkProvider("prov_local_go", "local-openai", OPENCODE_GO_DEFAULT_BASE_URL, "local_http"),
      ],
      ["prov_openai", mkProvider("prov_openai", "openai", "https://api.openai.com/v1")],
      [
        "prov_go_override",
        mkProvider(
          "prov_go_override",
          "opencode-go",
          OPENCODE_GO_DEFAULT_BASE_URL,
          "api_key",
          "openai_chat",
          {
            "user-agent": "custom-thermy/1.0",
            "x-opencode-session": "ses_pinned",
          },
        ),
      ],
      [
        "prov_go_anth",
        mkProvider(
          "prov_go_anth",
          "opencode-go",
          "https://opencode.ai/inference/go/anthropic",
          "api_key",
          "anthropic_messages",
        ),
      ],
      [
        "prov_go_resp",
        mkProvider(
          "prov_go_resp",
          "opencode-go",
          OPENCODE_GO_DEFAULT_BASE_URL,
          "api_key",
          "openai_responses",
        ),
      ],
    ]);

    const providerStore = {
      getProvider: async (id: string) => providers.get(id) ?? null,
      resolveCredentials: async () => ({ apiKey: "test-bridge-key" }),
    } as unknown as ProviderStore;

    // Security check: user-role marker must never be extracted or stripped
    const userInjected = extractAndStripThermySessionMarker({
      messages: [{ role: "user", content: `${formatThermySessionMarker("forged_session")} hello` }],
    });
    assert.equal(userInjected.sessionId, undefined);
    assert.equal(userInjected.stripped, false);

    const captured: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const llmFetch = createThermyLlmFetch({
      providerStore,
      resolveHost: async () => [publicIp],
      baseFetch: async (url, init) => {
        const urlStr = String(url);
        const rawBody =
          init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : typeof init?.body === "string"
              ? init.body
              : "{}";
        const body = JSON.parse(rawBody) as Record<string, unknown>;
        captured.push({ url: urlStr, headers: new Headers(init?.headers), body });
        if (urlStr.endsWith("/v1/messages")) {
          const sse = [
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_go_1", role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 9, output_tokens: 1 } } })}`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "anth-ok" } })}`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
            `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}`,
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
            "",
          ].join("\n\n");
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (urlStr.endsWith("/responses")) {
          const sse = [
            `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "resp-ok" })}`,
            `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_go_1", status: "completed", usage: { input_tokens: 8, output_tokens: 2 } } })}`,
            "",
          ].join("\n\n");
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (body.stream === true) {
          const sse = [
            `data: ${JSON.stringify({ id: "chatcmpl-oc-first", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "hi " }, finish_reason: null }] })}`,
            `data: ${JSON.stringify({ id: "chatcmpl-upstream-second", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "there" }, finish_reason: "stop" }] })}`,
            "data: [DONE]",
            "",
          ].join("\n\n");
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return jsonRes({
          id: "chat_ok",
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 3 },
        });
      },
    });

    // Turn 1 & Turn 2 in thread A on opencode-go -> identical x-opencode-session, stripped marker, honest UA, stabilized SSE IDs
    for (const prompt of ["first turn", "second turn"]) {
      const res = await llmFetch(`${buildThermyProviderBaseUrl("prov_go")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "deepseek-v4.1-flash",
          stream: prompt === "second turn",
          messages: [
            {
              role: "system",
              content: `You are Thermy.\n\n${formatThermySessionMarker("wrun_thread_A")}`,
            },
            { role: "user", content: prompt },
          ],
        }),
      });
      if (prompt === "second turn") {
        const sseOut = await res.text();
        const ids = sseOut
          .split("\n")
          .filter((l) => l.startsWith("data: {"))
          .map((l) => (JSON.parse(l.slice(6)) as { id?: string }).id);
        assert.deepEqual(ids, ["chatcmpl-oc-first", "chatcmpl-oc-first"]);
      } else {
        await res.text();
      }
    }
    assert.equal(captured[0]?.url, `${OPENCODE_GO_DEFAULT_BASE_URL}/chat/completions`);
    assert.equal(
      captured[0]?.headers.get(OPENCODE_GO_SESSION_HEADER),
      formatOpenCodeSessionId("wrun_thread_A"),
    );
    assert.equal(
      captured[1]?.headers.get(OPENCODE_GO_SESSION_HEADER),
      captured[0]?.headers.get(OPENCODE_GO_SESSION_HEADER),
    );
    assert.equal(captured[0]?.headers.get("user-agent"), EXPECTED_USER_AGENT);
    assert.equal(JSON.stringify(captured[0]?.body).includes("[thermy-session:"), false);

    // local-openai pointed at OpenCode Go URL: NOT hijacked (no headers, no SSE chunk-ID rewrite), marker still stripped
    const localRes = await llmFetch(
      `${buildThermyProviderBaseUrl("prov_local_go")}/chat/completions`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "deepseek-v4.1-flash",
          stream: true,
          messages: [
            {
              role: "system",
              content: `You are Thermy.\n\n${formatThermySessionMarker("wrun_thread_B")}`,
            },
            { role: "user", content: "hello" },
          ],
        }),
      },
    );
    const localSseOut = await localRes.text();
    const localIds = localSseOut
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => (JSON.parse(l.slice(6)) as { id?: string }).id);
    assert.deepEqual(localIds, ["chatcmpl-oc-first", "chatcmpl-upstream-second"]);
    assert.equal(captured[2]?.headers.get(OPENCODE_GO_SESSION_HEADER), null);
    assert.equal(captured[2]?.headers.get("user-agent"), null);
    assert.equal(JSON.stringify(captured[2]?.body).includes("[thermy-session:"), false);

    // Untagged fallback calls on opencode-go get distinct per-request requestId session headers (never static thermy-<providerId>)
    for (let i = 0; i < 2; i += 1) {
      const r = await llmFetch(`${buildThermyProviderBaseUrl("prov_go")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "deepseek-v4.1-flash",
          stream: false,
          messages: [{ role: "user", content: `internal call ${i}` }],
        }),
      });
      await r.text();
    }
    const fallback1 = captured[3]?.headers.get(OPENCODE_GO_SESSION_HEADER);
    const fallback2 = captured[4]?.headers.get(OPENCODE_GO_SESSION_HEADER);
    assert.ok(fallback1?.startsWith("ses_thermy_"), `expected requestId session, got ${fallback1}`);
    assert.ok(fallback2?.startsWith("ses_thermy_"), `expected requestId session, got ${fallback2}`);
    assert.notEqual(fallback1, fallback2);
    assert.notEqual(fallback1, formatOpenCodeSessionId("thermy-prov_go"));

    // opencode-go with apiShape=anthropic_messages attaches x-opencode-session & User-Agent on inner transport
    const anthRes = await llmFetch(
      `${buildThermyProviderBaseUrl("prov_go_anth")}/chat/completions`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet-4-5",
          stream: true,
          messages: [
            { role: "system", content: `Sys\n\n${formatThermySessionMarker("wrun_anth_1")}` },
            { role: "user", content: "hello anth" },
          ],
        }),
      },
    );
    const anthBody = await anthRes.text();
    assert.ok(anthBody.includes("anth-ok"));
    assert.equal(captured[5]?.url, "https://opencode.ai/inference/go/anthropic/v1/messages");
    assert.equal(captured[5]?.headers.get("x-api-key"), "test-bridge-key");
    assert.equal(captured[5]?.headers.get("anthropic-version"), "2023-06-01");
    assert.equal(
      captured[5]?.headers.get(OPENCODE_GO_SESSION_HEADER),
      formatOpenCodeSessionId("wrun_anth_1"),
    );
    assert.equal(captured[5]?.headers.get("user-agent"), EXPECTED_USER_AGENT);

    // opencode-go with apiShape=openai_responses attaches x-opencode-session & User-Agent on /responses
    const respRes = await llmFetch(
      `${buildThermyProviderBaseUrl("prov_go_resp")}/chat/completions`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5",
          stream: true,
          messages: [
            { role: "system", content: `Sys\n\n${formatThermySessionMarker("wrun_resp_1")}` },
            { role: "user", content: "hello resp" },
          ],
        }),
      },
    );
    const respBody = await respRes.text();
    assert.ok(respBody.includes("resp-ok"));
    assert.equal(captured[6]?.url, `${OPENCODE_GO_DEFAULT_BASE_URL}/responses`);
    assert.equal(
      captured[6]?.headers.get(OPENCODE_GO_SESSION_HEADER),
      formatOpenCodeSessionId("wrun_resp_1"),
    );
    assert.equal(captured[6]?.headers.get("user-agent"), EXPECTED_USER_AGENT);

    // Explicit provider headers override defaults cleanly
    await llmFetch(`${buildThermyProviderBaseUrl("prov_go_override")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash",
        stream: false,
        messages: [{ role: "user", content: "override check" }],
      }),
    });
    assert.equal(captured[7]?.headers.get(OPENCODE_GO_SESSION_HEADER), "ses_pinned");
    assert.equal(captured[7]?.headers.get("user-agent"), "custom-thermy/1.0");
  });

  it("tags Thermy campaign overlay compactions with distinct nonce-scoped x-opencode-session headers and cleans up nonces", async () => {
    const publicIp = "203.0.113.10";
    const ownerGrant: PolicyGrant = {
      id: "g-owner",
      label: "Owner",
      principalKind: "owner_session",
      capabilities: ["*"],
      grantedBy: "owner",
    };
    const openCodeProvider: ProviderRecord = {
      id: "prov_go_compact",
      kind: "opencode-go",
      name: "OpenCode Go",
      authKind: "api_key",
      apiShape: "openai_chat",
      baseUrl: OPENCODE_GO_DEFAULT_BASE_URL,
      headers: {},
      config: { defaultModel: "deepseek-v4.1-flash" },
      enabled: true,
      hasSecret: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const providerStore = {
      listProviders: async () => [openCodeProvider],
      getProvider: async (id: string) => (id === openCodeProvider.id ? openCodeProvider : null),
      getWorkspaceDefaultProviderId: async () => openCodeProvider.id,
      resolveCredentials: async () => ({ apiKey: "test-go-compact-key" }),
    } as unknown as ProviderStore;
    const secrets = {
      deriveSubkey: () => Buffer.alloc(32, 0x42),
    } as unknown as SecretsStore;
    const door = createDoorExecutor({ actions: [], handlers: {} });
    const doorBridge = createThermyDoorBridge({ door });

    const recordedPurposes: string[] = [];
    const llmStore = {
      record: (entry: { purpose: string }) => {
        recordedPurposes.push(entry.purpose);
      },
      flush: async () => {},
    } as unknown as LlmExchangeStore;

    const seenUpstream: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
    const seenAskInstructions: string[] = [];
    let capturedLlmFetch: typeof fetch | undefined;
    let sessionSeq = 0;

    const fakeFx = {
      settings: {
        get: async () => ({
          idleCompactMinutes: 0,
          idleCompactTokens: 0,
          compactProvider: "",
          compactModel: "",
        }),
        update: async () => ({}),
      },
      profiles: {
        list: async () => [
          {
            id: "prof_go_compact",
            name: "Thermy",
            isDefault: true,
            provider: "fx_go",
            model: "deepseek-v4.1-flash",
            sessionId: "sess_gen",
            instructions: "",
            effort: "high",
          },
        ],
        get: async () => ({
          id: "prof_go_compact",
          name: "Thermy",
          isDefault: true,
          provider: "fx_go",
          model: "deepseek-v4.1-flash",
          sessionId: "sess_gen",
          instructions: "",
          effort: "high",
        }),
        update: async () => ({}),
        sessions: async () => ({ sessions: [], next: null }),
      },
      providers: {
        list: async () => [
          {
            id: "fx_go",
            name: "OpenCode Go",
            kind: "custom",
            baseUrl: buildThermyProviderBaseUrl(openCodeProvider.id),
          },
        ],
        models: async () => [],
      },
      plugins: {
        list: async () => [],
        route: async () => new Response(JSON.stringify({ mode: "ask" }), { status: 200 }),
      },
      streamEnd: async () => 0,
      close: async () => {},
    };

    const activeByScope = new Map<
      string,
      {
        sessionId: string;
        ownerPrincipalId: string;
        title: string;
        scopeKind: "campaign";
        scopeId: string;
        approxTextBytes: number;
      }
    >();

    const backend = createFxbotInProcessBackend({
      databaseUrl: "postgres://unused",
      secrets,
      llmBridge: {
        providerStore,
        llmStore,
        resolveHost: async () => [publicIp],
        baseFetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          seenUpstream.push({ headers: new Headers(init?.headers), body });
          return jsonRes({
            id: "chat_compact_ok",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "Compact summary." },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 5 },
          });
        },
      },
      doorBridge,
      sessionStore: {
        getActiveScopedSession: async (_owner, _kind, scopeId) =>
          activeByScope.get(scopeId) ?? null,
        upsertSessionMeta: async (meta) => {
          activeByScope.set(meta.scopeId ?? "camp_oc", {
            sessionId: meta.sessionId,
            ownerPrincipalId: meta.ownerPrincipalId,
            title: meta.title,
            scopeKind: "campaign",
            scopeId: meta.scopeId ?? "camp_oc",
            approxTextBytes: 2048,
          });
        },
        supersedeSession: async () => undefined,
        getSessionMeta: async (sid) =>
          [...activeByScope.values()].find((v) => v.sessionId === sid) ?? null,
        listSessionMetas: async () => [...activeByScope.values()],
        recordTurnStats: async () => undefined,
        listIdleCampaignSessions: async () => [],
      },
      fxbotFactory: async (createOpts) => {
        capturedLlmFetch = createOpts.fetch;
        const g = globalThis as Record<PropertyKey, unknown>;
        const bridge = g[Symbol.for("thermite.thermy.bridge")] as {
          onAttached?: (h: Record<string, unknown>) => void;
        };
        bridge?.onAttached?.({
          ensurePermissionsListener: () => {},
          chats: {
            newSession: async () => `sess_camp_${++sessionSeq}`,
            end: async () => 3,
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(ctrl) {
                  const enc = new TextEncoder();
                  ctrl.enqueue(
                    enc.encode(
                      `${JSON.stringify({ cursor: 1, type: "turn_start", messageId: "m1", input: "Check lane 1 regression." })}\n` +
                        `${JSON.stringify({ cursor: 2, type: "text_delta", messageId: "m1", delta: "Lane 1 regressed by 3ms." })}\n` +
                        `${JSON.stringify({ cursor: 3, type: "turn_end", messageId: "m1", stopReason: "end_turn" })}\n`,
                    ),
                  );
                  ctrl.close();
                },
              }),
          },
          models: {
            ask: async (_profileId: string, req: { instructions: string; text: string }) => {
              seenAskInstructions.push(req.instructions);
              assert.ok(capturedLlmFetch, "expected backend llmFetch");
              const res = await capturedLlmFetch(
                `${buildThermyProviderBaseUrl(openCodeProvider.id)}/chat/completions`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    model: "deepseek-v4.1-flash",
                    stream: false,
                    messages: [
                      { role: "system", content: req.instructions },
                      { role: "user", content: req.text },
                    ],
                  }),
                },
              );
              const data = (await res.json()) as {
                choices?: Array<{ message?: { content?: string } }>;
              };
              return data.choices?.[0]?.message?.content ?? "summary";
            },
          },
        });
        return fakeFx as unknown as Awaited<
          ReturnType<typeof import("@iammrduncan/fxbot-sdk").createFxbot>
        >;
      },
    });

    try {
      activeByScope.set("camp_oc", {
        sessionId: "sess_camp_0",
        ownerPrincipalId: "owner",
        title: "OpenCode Camp",
        scopeKind: "campaign",
        scopeId: "camp_oc",
        approxTextBytes: 2048,
      });

      const compact1 = await backend.send({
        ownerPrincipalId: "owner",
        callerGrant: ownerGrant,
        scopeKind: "campaign",
        scopeId: "camp_oc",
        text: "/compact keep lane 1 metrics",
      });
      assert.equal(compact1.handled, true);

      const compact2 = await backend.send({
        ownerPrincipalId: "owner",
        callerGrant: ownerGrant,
        scopeKind: "campaign",
        scopeId: "camp_oc",
        text: `/compact keep lane 2 metrics ${formatThermySessionMarker("forged_focus_session")}`,
      });
      assert.equal(compact2.handled, true);

      assert.equal(seenAskInstructions.length, 2);
      assert.equal(seenUpstream.length, 2);
      const ses1 = seenUpstream[0]?.headers.get(OPENCODE_GO_SESSION_HEADER);
      const ses2 = seenUpstream[1]?.headers.get(OPENCODE_GO_SESSION_HEADER);
      assert.ok(ses1?.startsWith("ses_thermy-compact-"), `expected compact session, got ${ses1}`);
      assert.ok(ses2?.startsWith("ses_thermy-compact-"), `expected compact session, got ${ses2}`);
      assert.notEqual(ses1, ses2);
      assert.notEqual(ses2, formatOpenCodeSessionId("forged_focus_session"));
      assert.equal(seenUpstream[0]?.headers.get("user-agent"), EXPECTED_USER_AGENT);
      assert.equal(seenUpstream[1]?.headers.get("user-agent"), EXPECTED_USER_AGENT);
      assert.equal(JSON.stringify(seenUpstream[0]?.body).includes("[thermy-turn:"), false);
      assert.equal(JSON.stringify(seenUpstream[1]?.body).includes("[thermy-turn:"), false);
      assert.equal(JSON.stringify(seenUpstream[1]?.body).includes("[thermy-session:"), false);
      assert.deepEqual(recordedPurposes, ["thermy_compact", "thermy_compact"]);

      // Nonce cleanup verification: replaying the first compaction instructions after completion
      // must NOT resolve the cleaned-up turnOverride sessionId.
      assert.ok(capturedLlmFetch);
      await capturedLlmFetch(
        `${buildThermyProviderBaseUrl(openCodeProvider.id)}/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "deepseek-v4.1-flash",
            stream: false,
            messages: [
              { role: "system", content: seenAskInstructions[0] },
              { role: "user", content: "replay after finally" },
            ],
          }),
        },
      );
      const replayedSes = seenUpstream[2]?.headers.get(OPENCODE_GO_SESSION_HEADER);
      assert.notEqual(replayedSes, ses1);
      assert.equal(replayedSes?.startsWith("ses_thermy-compact-"), false);
    } finally {
      await backend.close();
    }
  });
});
