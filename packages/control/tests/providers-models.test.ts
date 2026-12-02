import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isThermiteError } from "@thermite/core/errors";
import {
  createProviderModelCache,
  DEFAULT_MODEL_CACHE_ERROR_TTL_MS,
  DEFAULT_MODEL_CACHE_SUCCESS_TTL_MS,
  sanitizeProviderWarning,
} from "../src/providers/cache.ts";
import { parseModels, probeProviderModels } from "../src/providers/catalog.ts";
import {
  assertSafeProviderUrl,
  createSafeProviderFetch,
  isBlockedProviderIp,
  verifySafeProviderHost,
} from "../src/providers/ssrf.ts";
import {
  createProviderStore,
  type ProviderRecord,
  type UpdateProviderConfigInput,
} from "../src/providers/store.ts";
import { migrateControlDb } from "../src/record/index.ts";
import { createSecretsStore } from "../src/secrets.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const ip4 = (...o: number[]) => o.join(".");
const [IMDS, LINK_LOCAL, ALI_META, LAN_PRIV] = [
  ip4(169, 254, 169, 254),
  ip4(169, 254, 12, 34),
  ip4(100, 100, 100, 200),
  ip4(192, 168, 1, 42),
];
const [DOC_LAN, DOC_PUB] = ["192.0.2.10", "203.0.113.10"];
const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const makeJwt = (claims: Record<string, unknown>) =>
  `${Buffer.from('{"typ":"JWT"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
const mkProv = (o: Partial<ProviderRecord> = {}): ProviderRecord => ({
  id: "prv_oa",
  kind: "openai",
  name: "OpenAI",
  authKind: "api_key",
  apiShape: "openai_chat",
  baseUrl: "https://api.openai.com/v1",
  headers: {},
  config: {},
  enabled: true,
  hasSecret: true,
  createdAt: "2026-12-02T00:00:00.000Z",
  updatedAt: "2026-12-02T00:00:00.000Z",
  ...o,
});

test("ssrf: blocks metadata/rebinding/redirects/oversized bodies while allowing loopback & local_http LAN", async () => {
  for (const ip of [
    IMDS,
    LINK_LOCAL,
    "0.0.0.0",
    ALI_META,
    "::",
    "fe80::1",
    "febf::1",
    "fe80::1%eth0",
    "fd00:ec2::254",
    `::ffff:${IMDS}`,
    `::ffff:0:${IMDS}`,
    `::${IMDS}`,
    `64:ff9b::${IMDS}`,
    "2002:a9fe:a9fe::1",
  ])
    assert.equal(isBlockedProviderIp(ip), true, ip);
  for (const ok of ["127.0.0.1", "::1", DOC_LAN, DOC_PUB, LAN_PRIV])
    assert.equal(isBlockedProviderIp(ok), false, ok);

  for (const bad of [
    `http://${IMDS}/latest/meta-data`,
    `https://${IMDS}/v1`,
    "http://0xa9fea9fe/latest",
    "http://metadata.google.internal./v1",
    "http://sub.metadata.google.internal/v1",
    "http://instance-data.ec2.internal/v1",
    "http://[::]/v1",
    "http://[fe80::1]/v1",
    "http://[fd00:ec2::254]/v1",
    "ftp://example.com/v1",
    "https://u:p@api.openai.com/v1",
  ])
    assert.throws(
      () => assertSafeProviderUrl(bad, true),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );

  assert.throws(
    () => assertSafeProviderUrl(`http://${DOC_LAN}:11434/v1`, false),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );
  assert.equal(
    assertSafeProviderUrl(`http://${DOC_LAN}:11434/v1/`, true),
    `http://${DOC_LAN}:11434/v1`,
  );
  assert.equal(
    assertSafeProviderUrl("http://127.0.0.1:11434/v1/", false),
    "http://127.0.0.1:11434/v1",
  );
  assert.equal(assertSafeProviderUrl("http://[::1]:8080/v1/", false), "http://[::1]:8080/v1");

  await assert.rejects(
    () => verifySafeProviderHost("https://rebind.example/v1", async () => [DOC_PUB, IMDS]),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );
  assert.deepEqual(
    await verifySafeProviderHost("https://miss.example/v1", async () => {
      throw new Error("ENOTFOUND");
    }),
    { ok: false, error: "ENOTFOUND" },
  );

  let [seenRedirect, cancelled, calls] = ["", false, 0];
  const safeFetch = createSafeProviderFetch({
    resolveHost: async () => [DOC_PUB],
    fetch: async (_u, init) => {
      calls += 1;
      seenRedirect = init?.redirect ?? "";
      return new Response(
        new ReadableStream({
          cancel: () => {
            cancelled = true;
          },
        }),
        {
          status: 302,
          headers: { location: `http://${IMDS}/latest/meta-data/` },
        },
      );
    },
  });
  await assert.rejects(
    () => safeFetch("https://evil.example/v1/models"),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR" && /redirect/i.test(e.message),
  );
  assert.deepEqual(
    { seenRedirect, cancelled, calls },
    { seenRedirect: "manual", cancelled: true, calls: 1 },
  );

  const lanSpec = {
    kind: "ollama",
    authKind: "local_http" as const,
    apiShape: "openai_chat" as const,
    baseUrl: `http://${DOC_LAN}:11434/v1`,
  };
  await assert.rejects(
    () =>
      probeProviderModels(lanSpec, {
        maxBodyBytes: 64,
        fetch: async () => jsonRes({ data: [{ id: "x".repeat(200) }] }),
      }),
    (e) => isThermiteError(e) && e.code === "INTERNAL" && /exceeded 64 bytes/i.test(e.message),
  );
  const lan = await probeProviderModels(lanSpec, {
    fetch: async (u, init) => {
      assert.equal(String(u), `http://${DOC_LAN}:11434/v1/models`);
      assert.equal(init?.redirect, "manual");
      return jsonRes({ data: [{ id: "qwen3-coder:30b", max_model_len: 131072 }] });
    },
  });
  assert.deepEqual(lan.models, [{ id: "qwen3-coder:30b", contextWindow: 131072 }]);
  assert.ok(lan.latencyMs >= 0);
});

test("catalog: grok_plan x-userid header and parseModels filtering + supportedEfforts", async () => {
  const seen: Array<{ url: string; auth: string | null; uid: string | null }> = [];
  const mockFetch: typeof fetch = async (u, init) => {
    const h = new Headers(init?.headers);
    seen.push({ url: String(u), auth: h.get("authorization"), uid: h.get("x-userid") });
    return jsonRes({ data: [{ id: "grok-3", context_window: 131072 }] });
  };
  const opts = { fetch: mockFetch, resolveHost: async () => [DOC_PUB] };
  const base = { kind: "grok", authKind: "grok_plan" as const, apiShape: "plan" as const };
  await probeProviderModels({ ...base, accessToken: "tok-1", accountId: "usr_42" }, opts);
  const jwt = makeJwt({ sub: "usr_jwt_99" });
  await probeProviderModels({ ...base, accessToken: jwt }, opts);
  await probeProviderModels({ ...base, accessToken: "opaque" }, opts);
  assert.deepEqual(seen, [
    { url: "https://cli-chat-proxy.grok.com/v1/models", auth: "Bearer tok-1", uid: "usr_42" },
    { url: "https://cli-chat-proxy.grok.com/v1/models", auth: `Bearer ${jwt}`, uid: "usr_jwt_99" },
    { url: "https://cli-chat-proxy.grok.com/v1/models", auth: "Bearer opaque", uid: null },
  ]);

  const parsed = parseModels({
    data: [
      { id: "e1", type: "embedding" },
      { id: "a1", type: "audio" },
      { id: "i1", type: "IMAGE" },
      { id: "t1", type: "tts" },
      { id: "w1", type: "whisper" },
      { id: "m1", type: "moderation" },
      { id: "img-only", architecture: { output_modalities: ["image"] } },
      { slug: "hid", visibility: "hide", priority: 0 },
      { slug: "off", supported_in_api: false },
      {
        slug: "gpt-6.2-sol",
        display_name: "GPT-6.2 Sol",
        priority: 1,
        context_window: 400000,
        supported_reasoning_levels: [
          { effort: "low" },
          { effort: "medium" },
          { effort: "high" },
          { effort: "xhigh" },
        ],
      },
      {
        id: "deepseek/r1",
        type: "language",
        context_length: 131072,
        architecture: { output_modalities: ["text", "image"] },
        supported_parameters: ["reasoning"],
      },
      { id: "custom-r", reasoning_efforts: ["low", "HIGH", "low", "unknown-tier"] },
      { id: "llama-3.3-70b", type: "model" },
    ],
  });
  assert.deepEqual(parsed, [
    {
      id: "gpt-6.2-sol",
      name: "GPT-6.2 Sol",
      contextWindow: 400000,
      supportedEfforts: ["low", "medium", "high", "xhigh"],
      supportsReasoning: true,
    },
    { id: "deepseek/r1", contextWindow: 131072, supportsReasoning: true },
    { id: "custom-r", supportedEfforts: ["low", "high"], supportsReasoning: true },
    { id: "llama-3.3-70b" },
  ]);
});

test("cache: 5m TTL hit, refresh bypass, 15s backoff, stale/static fallback, sanitized warning, typed skip, invalidation", async () => {
  assert.equal(DEFAULT_MODEL_CACHE_SUCCESS_TTL_MS, 300_000);
  assert.equal(DEFAULT_MODEL_CACHE_ERROR_TTL_MS, 15_000);
  let clock = 1_750_000_000_000;
  const cache = createProviderModelCache({ now: () => clock });
  const oa = mkProv({
    config: { defaultModel: "gpt-5", modelIds: ["pinned-1"], contextWindow: 128000 },
  });
  const ant = mkProv({
    id: "prv_ant",
    kind: "anthropic",
    apiShape: "anthropic_messages",
    config: { modelIds: ["claude-custom"] },
  });
  const secretKey = "test-top-secret-key-999";
  let [credCalls, probeCalls, mode] = [0, 0, "v1" as "v1" | "v2" | "v3" | "fail"];
  const creds = async () => {
    credCalls += 1;
    return { apiKey: secretKey };
  };
  const probeFn = async () => {
    probeCalls += 1;
    if (mode === "v1")
      return { models: [{ id: "gpt-5", contextWindow: 200000 }, { id: "o3" }], latencyMs: 12 };
    if (mode === "v2") return { models: [{ id: "gpt-5.1" }], latencyMs: 10 };
    if (mode === "v3") return { models: [{ id: "gpt-5.2" }], latencyMs: 9 };
    throw new Error(
      `HTTP 502 Authorization: Bearer leak-tok key=${secretKey} jwt=${makeJwt({ sub: "u" })}`,
    );
  };

  const r1 = await cache.getModels(oa, creds, { probeFn });
  assert.equal(r1.source, "live");
  assert.deepEqual(r1.models, [
    { id: "gpt-5", contextWindow: 200000 },
    { id: "o3" },
    { id: "pinned-1", contextWindow: 128000 },
  ]);
  clock += 299_999;
  const r2 = await cache.getModels(oa, creds, { probeFn });
  assert.equal(r2.source, "cache");
  assert.deepEqual([probeCalls, credCalls], [1, 1]);

  mode = "v2";
  assert.equal(
    (await cache.getModels(oa, creds, { refresh: true, probeFn })).models[0]?.id,
    "gpt-5.1",
  );

  clock += 300_001;
  mode = "fail";
  const r4 = await cache.getModels(oa, creds, { probeFn });
  assert.equal(r4.source, "stale");
  assert.equal(r4.stale, true);
  assert.equal(r4.models[0]?.id, "gpt-5.1");
  assert.ok(r4.warning?.includes("HTTP 502"));
  for (const leak of [secretKey, "leak-tok", "eyJ"])
    assert.equal(r4.warning?.includes(leak), false);
  assert.equal(probeCalls, 3);

  clock += 10_000;
  assert.equal((await cache.getModels(oa, creds, { probeFn })).source, "stale");
  assert.equal(probeCalls, 3); // 15s backoff suppresses re-probe

  mode = "v3";
  const r6 = await cache.getModels(oa, creds, { refresh: true, probeFn });
  assert.equal(r6.source, "live");
  assert.equal(r6.stale, undefined);
  assert.equal(r6.models[0]?.id, "gpt-5.2");

  mode = "fail";
  const antFail = await cache.getModels(ant, creds, { probeFn });
  assert.equal(antFail.source, "static");
  assert.equal(antFail.stale, true);
  assert.deepEqual(
    antFail.models.map((m) => m.id),
    ["claude-custom", "claude-sonnet-4-5", "claude-opus-4-1"],
  );
  clock += 15_001;
  mode = "v1";
  assert.equal((await cache.getModels(ant, creds, { probeFn })).source, "live");

  const vtx = mkProv({
    id: "prv_vtx",
    kind: "vertex",
    authKind: "service_account",
    baseUrl: null,
    config: { modelIds: ["google/gemini-2.5-flash"] },
  });
  const vtxRes = await cache.getModels(vtx, creds, { probeFn });
  assert.equal(vtxRes.source, "static");
  assert.equal(vtxRes.stale, undefined);
  assert.deepEqual(
    vtxRes.models.map((m) => m.id),
    ["google/gemini-2.5-flash", "google/gemini-2.5-pro"],
  );

  cache.invalidate("prv_oa");
  assert.equal((await cache.getModels(oa, creds, { probeFn })).source, "live");
  assert.equal((await cache.getModels(ant, creds, { probeFn })).source, "cache");
  cache.invalidateAll();
  assert.equal((await cache.getModels(ant, creds, { probeFn })).source, "live");
  assert.equal(
    sanitizeProviderWarning(new Error("https://u:pw123@host/v1")).includes("pw123"),
    false,
  );

  const e2e = createProviderModelCache({
    now: () => clock,
    resolveHost: async () => [DOC_PUB],
    fetch: async () => jsonRes({ data: [{ id: "gpt-5" }] }),
  });
  assert.equal((await e2e.getModels(oa, creds)).source, "live");
  assert.equal((await e2e.getModels(oa, creds)).source, "cache");
});

test("store: updateProviderConfig (non-secret merge/clear/rejections) & workspace defaultProviderId auto-clear", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-prov-models-"));
  const sql = await createTestPgSql();
  try {
    await migrateControlDb(sql);
    const store = createProviderStore(sql, await createSecretsStore(sql, join(dir, "secret.key")));
    const ant = await store.connectProvider({
      id: "ant-1",
      kind: "anthropic",
      apiKey: "test-ant-1",
      config: { keep: "v1" },
    });
    await store.connectProvider({
      id: "oa-1",
      kind: "openai",
      apiKey: "test-oa-1",
      enabled: false,
    });

    const up = await store.updateProviderConfig("ant-1", {
      name: "Anthropic Lab",
      defaultModel: " claude-opus-4-1 ",
      defaultEffort: "high",
      modelIds: ["claude-opus-4-1", " claude-sonnet-4-5 ", "claude-opus-4-1"],
      contextWindow: 200000,
    });
    assert.equal(up.name, "Anthropic Lab");
    assert.equal(up.baseUrl, ant.baseUrl);
    assert.deepEqual(up.config, {
      keep: "v1",
      defaultModel: "claude-opus-4-1",
      defaultEffort: "high",
      modelIds: ["claude-opus-4-1", "claude-sonnet-4-5"],
      contextWindow: 200000,
    });
    assert.deepEqual(await store.resolveCredentials("ant-1"), { apiKey: "test-ant-1" });

    const clr = await store.updateProviderConfig("ant-1", {
      defaultModel: null,
      defaultEffort: null,
      contextWindow: null,
      modelIds: [],
    });
    assert.deepEqual(clr.config, { keep: "v1" });

    for (const badPatch of [
      { baseUrl: "https://evil.example/v1" },
      { headers: { x: "1" } },
      { apiKey: "x" },
      { accessToken: "x" },
      { refreshToken: "x" },
      { serviceAccount: "{}" },
      { private_key: "k" },
      { authorization: "Bearer x" },
      { unknownKey: 1 },
      { defaultEffort: "turbo" },
      { defaultModel: "  " },
      { defaultModel: "bad\nid" },
      { defaultModel: "m".repeat(1025) },
      { contextWindow: 0 },
      { contextWindow: 1.5 },
      { modelIds: ["ok", ""] },
      { name: "  " },
    ]) {
      await assert.rejects(
        () => store.updateProviderConfig("ant-1", badPatch as unknown as UpdateProviderConfigInput),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );
    }
    await assert.rejects(
      () => store.updateProviderConfig("missing", { name: "X" }),
      (e) => isThermiteError(e) && e.code === "NOT_FOUND",
    );

    assert.equal(await store.getWorkspaceDefaultProviderId(), null);
    await assert.rejects(
      () => store.setWorkspaceDefaultProviderId("missing"),
      (e) => isThermiteError(e) && e.code === "NOT_FOUND",
    );
    await assert.rejects(
      () => store.setWorkspaceDefaultProviderId("oa-1"),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );

    await sql`INSERT INTO thermite_settings (section, value) VALUES ('models', '{"keepSibling":true}'::jsonb)`;
    assert.equal(await store.setWorkspaceDefaultProviderId("ant-1"), "ant-1");
    assert.equal(await store.getWorkspaceDefaultProviderId(), "ant-1");
    const [row] = await sql`SELECT value FROM thermite_settings WHERE section = 'models'`;
    assert.deepEqual(typeof row?.value === "string" ? JSON.parse(row.value) : row?.value, {
      keepSibling: true,
      defaultProviderId: "ant-1",
    });

    await store.updateProviderConfig("oa-1", { enabled: true });
    await store.removeProvider("oa-1");
    assert.equal(await store.getWorkspaceDefaultProviderId(), "ant-1");
    await store.removeProvider("ant-1");
    assert.equal(await store.getWorkspaceDefaultProviderId(), null);
    assert.equal(await store.setWorkspaceDefaultProviderId(null), null);
  } finally {
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});
