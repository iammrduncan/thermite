import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { OPENCODE_GO_USER_AGENT } from "@thermite/core";
import {
  formatOpenCodeSessionId,
  OPENCODE_GO_DEFAULT_BASE_URL,
  OPENCODE_GO_MODELS_URL,
  OPENCODE_GO_SESSION_HEADER,
} from "@thermite/core/providers";
import {
  buildThermyProviderBaseUrl,
  createThermyLlmFetch,
  extractAndStripThermySessionMarker,
  formatThermySessionMarker,
  resolveProviderBaseUrl,
} from "../src/plugins/thermy/src/llm-bridge.ts";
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
import { createSecretsStore } from "../src/secrets.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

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
    assert.equal(entry.keyPage, "https://opencode.ai/docs/console/go/");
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

  it("rewrites OpenCode Go model probes to /inference/go/v1/models, sends honest User-Agent, and parses limit.context", async () => {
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

    // 1. Native opencode-go catalog kind (without explicit baseUrl)
    const seenUrls: string[] = [];
    const seenHeaders: Headers[] = [];
    const nativeProbe = await testProviderConnection(
      {
        kind: "opencode-go",
        authKind: "api_key",
        apiShape: "openai_chat",
        apiKey: "test-go-key",
      },
      {
        fetch: async (url, init) => {
          seenUrls.push(String(url));
          seenHeaders.push(new Headers(init?.headers));
          return jsonRes(sampleCatalog);
        },
      },
    );
    assert.equal(nativeProbe.ok, true);
    assert.equal(seenUrls[0], OPENCODE_GO_MODELS_URL);
    assert.equal(seenHeaders[0]?.get("authorization"), "Bearer test-go-key");
    assert.equal(seenHeaders[0]?.get("user-agent"), OPENCODE_GO_USER_AGENT);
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

    // 2. Existing Custom OpenAI-compatible (local-openai) pointing at OpenCode Go URL
    const customModels = await listProviderModels(
      {
        kind: "local-openai",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: OPENCODE_GO_DEFAULT_BASE_URL,
        apiKey: "test-custom-go-key",
      },
      {
        fetch: async (url, init) => {
          seenUrls.push(String(url));
          seenHeaders.push(new Headers(init?.headers));
          return jsonRes(sampleCatalog);
        },
      },
    );
    assert.equal(seenUrls[1], OPENCODE_GO_MODELS_URL);
    assert.equal(seenHeaders[1]?.get("user-agent"), OPENCODE_GO_USER_AGENT);
    assert.equal(customModels[0]?.contextWindow, 1_000_000);

    // 3. Respects caller-provided User-Agent regardless of casing
    await listProviderModels(
      {
        kind: "opencode-go",
        authKind: "api_key",
        apiShape: "openai_chat",
        apiKey: "test-go-key",
        headers: { "User-Agent": "custom-client/9.9" },
      },
      {
        fetch: async (url, init) => {
          seenUrls.push(String(url));
          seenHeaders.push(new Headers(init?.headers));
          return jsonRes(sampleCatalog);
        },
      },
    );
    assert.equal(seenUrls[2], OPENCODE_GO_MODELS_URL);
    assert.equal(seenHeaders[2]?.get("user-agent"), "custom-client/9.9");

    // 4. SSRF / host-spoof negative check: lookalike host must NOT rewrite or attach OpenCode Go UA
    await listProviderModels(
      {
        kind: "local-openai",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "https://opencode.ai.evil.example/inference/go/openai/v1",
      },
      {
        fetch: async (url, init) => {
          seenUrls.push(String(url));
          seenHeaders.push(new Headers(init?.headers));
          return jsonRes({ data: [{ id: "spoof-model", context_window: 32_768 }] });
        },
      },
    );
    assert.equal(seenUrls[3], "https://opencode.ai.evil.example/inference/go/openai/v1/models");
    assert.equal(seenHeaders[3]?.get("user-agent"), null);

    // 5. parseModels falls back to limit.context only when primary context fields are absent
    const parsed = parseModels({
      data: [
        { id: "primary-ctx", context_window: 128_000, limit: { context: 64_000 } },
        { id: "limit-ctx", limit: { context: 256_000 } },
      ],
    });
    assert.equal(parsed[0]?.contextWindow, 128_000);
    assert.equal(parsed[1]?.contextWindow, 256_000);
  });

  it("attaches stable per-thread OpenCode Go headers in Thermy llm-bridge, strips markers, and stabilizes SSE chunk IDs", async () => {
    const publicIp = "203.0.113.10";
    const mkProvider = (
      id: string,
      kind: string,
      baseUrl: string | null,
      authKind: ProviderRecord["authKind"] = "api_key",
      headers: Record<string, string> = {},
    ): ProviderRecord => ({
      id,
      kind,
      name: id,
      authKind,
      apiShape: "openai_chat",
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
        "prov_custom_go",
        mkProvider("prov_custom_go", "local-openai", OPENCODE_GO_DEFAULT_BASE_URL, "local_http"),
      ],
      [
        "prov_spoof",
        mkProvider(
          "prov_spoof",
          "local-openai",
          "https://opencode.ai.evil.example/inference/go/openai/v1",
          "local_http",
        ),
      ],
      ["prov_openai", mkProvider("prov_openai", "openai", "https://api.openai.com/v1")],
      [
        "prov_go_override",
        mkProvider("prov_go_override", "opencode-go", OPENCODE_GO_DEFAULT_BASE_URL, "api_key", {
          "user-agent": "custom-thermy/1.0",
          "x-opencode-session": "ses_pinned",
        }),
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
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        captured.push({ url: String(url), headers: new Headers(init?.headers), body });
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

    // Turn 1 & Turn 2 in thread A -> identical x-opencode-session, stripped marker, honest UA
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
    assert.equal(captured[0]?.headers.get("user-agent"), OPENCODE_GO_USER_AGENT);
    assert.equal(JSON.stringify(captured[0]?.body).includes("[thermy-session:"), false);

    // Thread B -> distinct x-opencode-session
    await llmFetch(`${buildThermyProviderBaseUrl("prov_custom_go")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash",
        stream: false,
        messages: [
          {
            role: "system",
            content: `You are Thermy.\n\n${formatThermySessionMarker("wrun_thread_B")}`,
          },
          { role: "user", content: "hello" },
        ],
      }),
    });
    assert.equal(
      captured[2]?.headers.get(OPENCODE_GO_SESSION_HEADER),
      formatOpenCodeSessionId("wrun_thread_B"),
    );
    assert.notEqual(
      captured[2]?.headers.get(OPENCODE_GO_SESSION_HEADER),
      captured[0]?.headers.get(OPENCODE_GO_SESSION_HEADER),
    );
    assert.equal(captured[2]?.headers.get("user-agent"), OPENCODE_GO_USER_AGENT);

    // Spoofed host & non-OpenCode provider: zero OpenCode Go headers, marker still stripped
    for (const pid of ["prov_spoof", "prov_openai"]) {
      await llmFetch(`${buildThermyProviderBaseUrl(pid)}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5",
          stream: false,
          messages: [
            { role: "system", content: `System\n\n${formatThermySessionMarker("wrun_thread_C")}` },
            { role: "user", content: "ping" },
          ],
        }),
      });
    }
    assert.equal(captured[3]?.headers.get(OPENCODE_GO_SESSION_HEADER), null);
    assert.equal(captured[3]?.headers.get("user-agent"), null);
    assert.equal(JSON.stringify(captured[3]?.body).includes("[thermy-session:"), false);
    assert.equal(captured[4]?.headers.get(OPENCODE_GO_SESSION_HEADER), null);
    assert.equal(captured[4]?.headers.get("user-agent"), null);
    assert.equal(JSON.stringify(captured[4]?.body).includes("[thermy-session:"), false);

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
    assert.equal(captured[5]?.headers.get(OPENCODE_GO_SESSION_HEADER), "ses_pinned");
    assert.equal(captured[5]?.headers.get("user-agent"), "custom-thermy/1.0");
  });
});
