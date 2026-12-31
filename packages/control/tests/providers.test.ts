import assert from "node:assert/strict";
import { createHash, createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isThermiteError } from "@thermite/core/errors";
import {
  buildPkceAuthorizeUrl,
  createGoogleServiceAccountJwt,
  createPkceChallenge,
  createProviderStore,
  exchangeOpenRouterKey,
  exchangePkceCode,
  exchangeServiceAccountToken,
  getProviderCatalogEntry,
  listProviderModels,
  loadProviderCatalog,
  normalizeProviderBaseUrl,
  OAUTH_PRESETS,
  pollDeviceCodeToken,
  refreshOAuthToken,
  startDeviceCodeFlow,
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

async function setupStore() {
  const dir = await mkdtemp(join(tmpdir(), "thermite-providers-"));
  const sql = await createTestPgSql();
  await migrateControlDb(sql);
  const secrets = await createSecretsStore(sql, join(dir, "secret.key"));
  const store = createProviderStore(sql, secrets);
  return {
    sql,
    secrets,
    store,
    cleanup: async () => {
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("catalog: validates bundled entries, keyless local_http flags, and baseUrl normalization", () => {
  const catalog = loadProviderCatalog();
  const ids = new Set(catalog.map((p) => p.id));
  for (const required of [
    "vercel",
    "openai-chatgpt",
    "grok",
    "openrouter",
    "opencode-go",
    "huggingface",
    "anthropic",
    "openai",
    "deepseek",
    "google",
    "xai",
    "mistral",
    "groq",
    "fireworks",
    "together",
    "vertex",
    "ollama",
    "lmstudio",
    "vllm",
    "llamacpp",
    "local-openai",
  ]) {
    assert.ok(ids.has(required), `expected catalog entry "${required}"`);
  }

  for (const localId of ["ollama", "lmstudio", "vllm", "llamacpp", "local-openai"]) {
    const entry = getProviderCatalogEntry(localId);
    assert.equal(entry?.authKind, "local_http");
    assert.equal(entry?.keyless, true);
  }
  assert.equal(getProviderCatalogEntry("anthropic")?.apiShape, "anthropic_messages");
  assert.equal(getProviderCatalogEntry("vertex")?.connect, "service-account");
  assert.equal(getProviderCatalogEntry("openai-chatgpt")?.modelsDev, "chatgpt");
  assert.equal(getProviderCatalogEntry("google")?.modelsDev, "gemini");
  const openCodeGo = getProviderCatalogEntry("opencode-go");
  assert.equal(openCodeGo?.modelsDev, "opencode-go");
  assert.equal(openCodeGo?.baseUrl, "https://opencode.ai/inference/go/openai/v1");
  assert.equal(openCodeGo?.keyPage, "https://opencode.ai/console");
  assert.deepEqual(openCodeGo?.steps, [
    "Sign in, and subscribe to Go.",
    "Open API Keys, and choose Create API Key.",
  ]);

  // Every catalog entry referencing an oauth.preset must resolve cleanly in OAUTH_PRESETS.
  const presetEntries = catalog.filter((p) => p.oauth?.preset);
  assert.ok(presetEntries.length >= 5);
  for (const entry of presetEntries) {
    const presetName = entry.oauth?.preset ?? "";
    assert.ok(
      Object.hasOwn(OAUTH_PRESETS, presetName),
      `catalog provider "${entry.id}" references missing OAUTH_PRESETS["${presetName}"]`,
    );
    const preset = OAUTH_PRESETS[presetName as keyof typeof OAUTH_PRESETS];
    assert.equal(preset.flow, entry.oauth?.flow);
  }
  assert.equal(OAUTH_PRESETS.grok.deviceCodeUrl, "https://auth.x.ai/oauth2/device/code");
  assert.equal(OAUTH_PRESETS.grok.authorizeUrl, "https://auth.x.ai/oauth2/authorize");
  assert.equal(OAUTH_PRESETS.grok.tokenUrl, "https://auth.x.ai/oauth2/token");
  assert.ok(OAUTH_PRESETS.grok.scope.includes("grok-cli:access"));

  // HTTPS + loopback + LAN HTTP (when allowed) normalize cleanly.
  assert.equal(normalizeProviderBaseUrl("https://api.openai.com/v1/"), "https://api.openai.com/v1");
  assert.equal(
    normalizeProviderBaseUrl("http://127.0.0.1:11434/v1///"),
    "http://127.0.0.1:11434/v1",
  );
  assert.equal(
    normalizeProviderBaseUrl("http://192.0.2.10:8080/v1/", { allowHttpLan: true }),
    "http://192.0.2.10:8080/v1",
  );

  // Non-loopback HTTP blocked unless allowHttpLan is enabled.
  assert.throws(
    () => normalizeProviderBaseUrl("http://192.0.2.10:8080/v1"),
    (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );

  // Dangerous schemes and credential-in-URL are always rejected.
  for (const bad of [
    "javascript:alert(1)",
    "file:///etc/passwd",
    "ftp://192.0.2.10/v1",
    "https://user:pass@api.openai.com/v1",
    "http://user@192.0.2.10:8080/v1",
    "",
  ]) {
    assert.throws(
      () => normalizeProviderBaseUrl(bad, { allowHttpLan: true }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
  }
});

test("oauth: RFC-8628 device code flow handles pending -> slow_down -> success and failure modes", async () => {
  let clock = 1_750_000_000_000;
  const sleeps: number[] = [];
  const cfg = {
    deviceCodeUrl: OAUTH_PRESETS.vercel.deviceCodeUrl,
    tokenUrl: OAUTH_PRESETS.vercel.tokenUrl,
    clientId: "thermite-cli",
    scope: OAUTH_PRESETS.vercel.scope,
  };

  let step = 0;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = new URLSearchParams(String(init?.body ?? ""));
    if (url === cfg.deviceCodeUrl) {
      assert.equal(body.get("client_id"), "thermite-cli");
      return jsonRes({
        device_code: "dev-code-1",
        user_code: "ABCD-EFGH",
        verification_uri: "https://vercel.com/device",
        verification_uri_complete: "https://vercel.com/device?user_code=ABCD-EFGH",
        expires_in: 120,
        interval: 2,
      });
    }
    assert.equal(url, cfg.tokenUrl);
    assert.equal(body.get("device_code"), "dev-code-1");
    step += 1;
    if (step === 1) return jsonRes({ error: "authorization_pending" }, 400);
    if (step === 2) return jsonRes({ error: "slow_down" }, 400);
    return jsonRes({
      access_token: "test-device-access-tok",
      refresh_token: "test-device-refresh-tok",
      token_type: "Bearer",
      expires_in: 3600,
    });
  };

  const state = await startDeviceCodeFlow(cfg, { fetch: mockFetch, now: () => clock });
  assert.equal(state.userCode, "ABCD-EFGH");
  assert.equal(state.intervalSec, 2);
  assert.equal(state.expiresAt, clock + 120_000);

  const token = await pollDeviceCodeToken(cfg, state, {
    fetch: mockFetch,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });
  assert.deepEqual(sleeps, [2000, 7000]);
  assert.equal(token.accessToken, "test-device-access-tok");
  assert.equal(token.refreshToken, "test-device-refresh-tok");
  assert.equal(token.expiresAt, clock + 3_600_000);

  // access_denied fails immediately.
  await assert.rejects(
    () =>
      pollDeviceCodeToken(cfg, state, {
        fetch: async () => jsonRes({ error: "access_denied" }, 400),
        now: () => clock,
        sleep: async () => {},
      }),
    (err) => isThermiteError(err) && err.code === "UNAUTHORIZED" && /denied/i.test(err.message),
  );

  // expired_token fails immediately.
  await assert.rejects(
    () =>
      pollDeviceCodeToken(cfg, state, {
        fetch: async () => jsonRes({ error: "expired_token" }, 400),
        now: () => clock,
        sleep: async () => {},
      }),
    (err) => isThermiteError(err) && err.code === "UNAUTHORIZED" && /expired/i.test(err.message),
  );

  // Deadline expiry fails before making another request.
  await assert.rejects(
    () =>
      pollDeviceCodeToken(cfg, state, {
        fetch: async () => {
          throw new Error("should not fetch past deadline");
        },
        now: () => state.expiresAt + 1,
      }),
    (err) => isThermiteError(err) && err.code === "UNAUTHORIZED" && /expired/i.test(err.message),
  );

  // AbortSignal cancels cleanly during sleep.
  const ac = new AbortController();
  const aborting = pollDeviceCodeToken(cfg, state, {
    fetch: async () => jsonRes({ error: "authorization_pending" }, 400),
    now: () => clock,
    signal: ac.signal,
  });
  setTimeout(() => ac.abort(), 15);
  await assert.rejects(
    () => aborting,
    (err) => err instanceof Error && err.name === "AbortError",
  );
});

test("oauth: RFC-7636 PKCE S256 challenge, authorize URL, code exchange, refresh, and OpenRouter key exchange", async () => {
  const pkce = createPkceChallenge();
  assert.equal(pkce.method, "S256");
  assert.ok(pkce.verifier.length >= 43);
  const expectedChallenge = createHash("sha256").update(pkce.verifier).digest("base64url");
  assert.equal(pkce.challenge, expectedChallenge);
  assert.ok(pkce.state.length >= 24);

  const authUrl = new URL(
    buildPkceAuthorizeUrl(
      {
        authorizeUrl: OAUTH_PRESETS.huggingface.authorizeUrl,
        tokenUrl: OAUTH_PRESETS.huggingface.tokenUrl,
        clientId: "thermite-hf",
        redirectUri: "http://127.0.0.1:8800/oauth/callback",
        scope: OAUTH_PRESETS.huggingface.scope,
      },
      pkce,
    ),
  );
  assert.equal(authUrl.searchParams.get("response_type"), "code");
  assert.equal(authUrl.searchParams.get("code_challenge"), pkce.challenge);
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authUrl.searchParams.get("state"), pkce.state);

  const now = 1_750_000_000_000;
  const exchanged = await exchangePkceCode(
    {
      tokenUrl: OAUTH_PRESETS.huggingface.tokenUrl,
      clientId: "thermite-hf",
      redirectUri: "http://127.0.0.1:8800/oauth/callback",
    },
    { code: "auth-code-99", verifier: pkce.verifier },
    {
      now: () => now,
      fetch: async (_url, init) => {
        const body = new URLSearchParams(String(init?.body ?? ""));
        assert.equal(body.get("grant_type"), "authorization_code");
        assert.equal(body.get("code"), "auth-code-99");
        assert.equal(body.get("code_verifier"), pkce.verifier);
        return jsonRes({
          access_token: "test-pkce-access-1",
          refresh_token: "test-pkce-refresh-1",
          expires_in: 1800,
        });
      },
    },
  );
  assert.equal(exchanged.accessToken, "test-pkce-access-1");
  assert.equal(exchanged.expiresAt, now + 1_800_000);

  const refreshed = await refreshOAuthToken(
    { tokenUrl: OAUTH_PRESETS.huggingface.tokenUrl, clientId: "thermite-hf" },
    "test-pkce-refresh-1",
    {
      now: () => now + 2_000_000,
      fetch: async (_url, init) => {
        const body = new URLSearchParams(String(init?.body ?? ""));
        assert.equal(body.get("grant_type"), "refresh_token");
        assert.equal(body.get("refresh_token"), "test-pkce-refresh-1");
        return jsonRes({ access_token: "test-pkce-access-2", expires_in: 3600 });
      },
    },
  );
  assert.equal(refreshed.accessToken, "test-pkce-access-2");
  assert.equal(refreshed.refreshToken, "test-pkce-refresh-1");

  const orKey = await exchangeOpenRouterKey(
    { code: "or-code-1", codeVerifier: pkce.verifier },
    {
      fetch: async (url, init) => {
        assert.equal(String(url), "https://openrouter.ai/api/v1/auth/keys");
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        assert.equal(parsed.code, "or-code-1");
        assert.equal(parsed.code_verifier, pkce.verifier);
        assert.equal(parsed.code_challenge_method, "S256");
        return jsonRes({ key: "test-openrouter-key-7", user_id: "usr-42" });
      },
    },
  );
  assert.deepEqual(orKey, { apiKey: "test-openrouter-key-7", userId: "usr-42" });
});

test("oauth: Google Vertex AI RS256 service account JWT signs with ephemeral RSA keypair and exchanges token", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const saJson = JSON.stringify({
    client_email: "thermite-test@example-project.iam.gserviceaccount.com",
    private_key: privateKey,
    token_uri: "https://oauth2.googleapis.com/token",
    project_id: "example-project",
  });

  const jwt = createGoogleServiceAccountJwt(saJson, { nowSec: 1_750_000_000 });
  const parts = jwt.split(".");
  assert.equal(parts.length, 3);
  const [hB64 = "", pB64 = "", sigB64 = ""] = parts;
  const header = JSON.parse(Buffer.from(hB64, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
  const payload = JSON.parse(Buffer.from(pB64, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
  assert.equal(header.alg, "RS256");
  assert.equal(payload.iss, "thermite-test@example-project.iam.gserviceaccount.com");
  assert.equal(payload.aud, "https://oauth2.googleapis.com/token");
  assert.equal(payload.exp, 1_750_003_600);
  const verified = createVerify("RSA-SHA256")
    .update(`${hB64}.${pB64}`)
    .verify(publicKey, sigB64, "base64url");
  assert.equal(verified, true);

  const nowMs = 1_750_000_000_000;
  const token = await exchangeServiceAccountToken(saJson, {
    now: () => nowMs,
    fetch: async (url, init) => {
      assert.equal(String(url), "https://oauth2.googleapis.com/token");
      const body = new URLSearchParams(String(init?.body ?? ""));
      assert.equal(body.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      const assertion = body.get("assertion") ?? "";
      const [ah = "", ap = "", asig = ""] = assertion.split(".");
      assert.equal(
        createVerify("RSA-SHA256").update(`${ah}.${ap}`).verify(publicKey, asig, "base64url"),
        true,
      );
      return jsonRes({ access_token: "test-vertex-access-1", expires_in: 3600 });
    },
  });
  assert.deepEqual(token, { accessToken: "test-vertex-access-1", expiresAt: nowMs + 3_600_000 });
});

test("store & probes: connects Anthropic, OAuth refresh, and keyless LAN HTTP on real PGlite without leaking secrets", async () => {
  const { sql, store, cleanup } = await setupStore();
  try {
    // 1. Direct Anthropic API key provider.
    const ant = await store.connectProvider({
      id: "ant-main",
      kind: "anthropic",
      name: "Anthropic Primary",
      apiKey: "test-anthropic-secret-42",
    });
    assert.equal(ant.id, "ant-main");
    assert.equal(ant.apiShape, "anthropic_messages");
    assert.equal(ant.hasSecret, true);
    assert.equal("apiKey" in ant, false);

    // 2. OAuth provider with refresh persistence via updateCredentials.
    const vc = await store.connectProvider({
      id: "vercel-gw",
      kind: "vercel",
      accessToken: "test-vc-access-v1",
      refreshToken: "test-vc-refresh-v1",
      expiresAt: 1_750_001_000_000,
    });
    assert.equal(vc.hasSecret, true);
    const updatedCreds = await store.updateCredentials("vercel-gw", {
      accessToken: "test-vc-access-v2",
      expiresAt: 1_750_005_000_000,
    });
    assert.equal(updatedCreds.accessToken, "test-vc-access-v2");
    assert.equal(updatedCreds.refreshToken, "test-vc-refresh-v1");
    assert.deepEqual(await store.resolveCredentials("vercel-gw"), {
      accessToken: "test-vc-access-v2",
      refreshToken: "test-vc-refresh-v1",
      expiresAt: 1_750_005_000_000,
    });

    // 3. Keyless LAN HTTP local-LM server (RFC-5737 address).
    const lan = await store.connectProvider({
      id: "lan-llama",
      kind: "local-openai",
      name: "LAN llama.cpp",
      baseUrl: "http://192.0.2.10:8080/v1/",
    });
    assert.equal(lan.baseUrl, "http://192.0.2.10:8080/v1");
    assert.equal(lan.authKind, "local_http");
    assert.equal(lan.hasSecret, false);
    assert.deepEqual(await store.resolveCredentials("lan-llama"), {});

    // Zero plaintext secrets in thermite_providers table or listProviders() output.
    const rawRows = await sql`SELECT * FROM thermite_providers`;
    const serializedTable = JSON.stringify(rawRows);
    for (const secretVal of [
      "test-anthropic-secret-42",
      "test-vc-access-v1",
      "test-vc-access-v2",
      "test-vc-refresh-v1",
    ]) {
      assert.equal(serializedTable.includes(secretVal), false);
    }
    const listed = await store.listProviders();
    assert.equal(listed.length, 3);
    assert.equal(JSON.stringify(listed).includes("test-anthropic-secret-42"), false);

    // Secrets decrypt cleanly via resolveCredentials.
    const antCreds = await store.resolveCredentials("ant-main");
    assert.deepEqual(antCreds, { apiKey: "test-anthropic-secret-42" });

    // Probe Anthropic (/v1/models with x-api-key + anthropic-version) and keyless LAN HTTP (/models without Authorization).
    const antProbe = await testProviderConnection(
      {
        kind: ant.kind,
        authKind: ant.authKind,
        apiShape: ant.apiShape,
        baseUrl: ant.baseUrl ?? undefined,
        apiKey: antCreds.apiKey,
      },
      {
        fetch: async (url, init) => {
          assert.equal(String(url), "https://api.anthropic.com/v1/models");
          const h = new Headers(init?.headers);
          assert.equal(h.get("x-api-key"), "test-anthropic-secret-42");
          assert.equal(h.get("anthropic-version"), "2023-06-01");
          return jsonRes({
            data: [{ id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" }],
          });
        },
      },
    );
    assert.equal(antProbe.ok, true);
    assert.equal(antProbe.models[0]?.id, "claude-sonnet-4-5");
    assert.equal(antProbe.models[0]?.name, "Claude Sonnet 4.5");
    assert.ok(antProbe.latencyMs >= 0);

    const lanModels = await listProviderModels(
      {
        kind: lan.kind,
        authKind: lan.authKind,
        apiShape: lan.apiShape,
        baseUrl: lan.baseUrl ?? undefined,
      },
      {
        fetch: async (url, init) => {
          assert.equal(String(url), "http://192.0.2.10:8080/v1/models");
          const h = new Headers(init?.headers);
          assert.equal(h.get("authorization"), null);
          return jsonRes({ data: [{ id: "qwen3-32b", max_model_len: 32768 }] });
        },
      },
    );
    assert.deepEqual(lanModels, [{ id: "qwen3-32b", contextWindow: 32768 }]);

    // Rejects smuggling secrets into headers/config.
    await assert.rejects(
      () =>
        store.connectProvider({
          kind: "local-openai",
          baseUrl: "http://192.0.2.10:8080/v1",
          headers: { Authorization: "Bearer leak" },
        }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    // Vertex service account seals JSON key out of thermite_providers.
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const saRaw = JSON.stringify({
      client_email: "vertex-store@example-project.iam.gserviceaccount.com",
      private_key: privateKey,
    });
    const vertex = await store.connectProvider({
      id: "vertex-1",
      kind: "vertex",
      serviceAccount: saRaw,
      config: { projectId: "example-project", location: "us-central1" },
    });
    assert.equal(vertex.authKind, "service_account");
    assert.equal(vertex.baseUrl, null);
    assert.equal(vertex.hasSecret, true);
    const vRows = await sql`SELECT * FROM thermite_providers WHERE id = 'vertex-1'`;
    assert.equal(JSON.stringify(vRows).includes("PRIVATE KEY"), false);
    assert.equal((await store.resolveCredentials("vertex-1")).serviceAccount, saRaw);

    // updateCredentials removes fields explicitly set to null.
    await store.updateCredentials("vercel-gw", { refreshToken: null });
    assert.equal((await store.resolveCredentials("vercel-gw")).refreshToken, undefined);

    // Probe error paths: 401 returns ok:false + throws UNAUTHORIZED from listProviderModels.
    const failFetch: typeof fetch = async () => jsonRes({ error: "bad key" }, 401);
    const failedProbe = await testProviderConnection(
      { kind: "openai", authKind: "api_key", apiShape: "openai_chat", apiKey: "bad-key" },
      { fetch: failFetch },
    );
    assert.equal(failedProbe.ok, false);
    assert.equal(failedProbe.status, 401);
    await assert.rejects(
      () =>
        listProviderModels(
          { kind: "openai", authKind: "api_key", apiShape: "openai_chat", apiKey: "bad-key" },
          { fetch: failFetch },
        ),
      (err) => isThermiteError(err) && err.code === "UNAUTHORIZED",
    );

    // Expanded catalog includes Cerebras and standard OpenAI-compatible inference providers.
    const catalog = loadProviderCatalog();
    const byId = new Map(catalog.map((c) => [c.id, c]));
    assert.equal(byId.get("cerebras")?.baseUrl, "https://api.cerebras.ai/v1");
    for (const id of [
      "cerebras",
      "sambanova",
      "deepinfra",
      "baseten",
      "nebius",
      "nvidia",
      "kimi",
      "qwen",
      "zai",
      "zhipuai",
      "minimax",
      "siliconflow",
      "friendli",
      "inception",
      "perplexity",
      "scaleway",
      "venice",
    ]) {
      const entry = byId.get(id);
      assert.ok(entry, `expected provider "${id}" in catalog`);
      assert.equal(entry.connect, "key");
      assert.ok(entry.baseUrl?.startsWith("https://"), `expected https baseUrl for "${id}"`);
    }

    // Provider config supports effort "max" plus optional temperature [0, 2] and topP (0, 1].
    const cerebrasConn = await store.connectProvider({
      id: "cbr-test",
      kind: "cerebras",
      apiKey: "synthetic-provider-key-for-test",
    });
    assert.equal(cerebrasConn.baseUrl, "https://api.cerebras.ai/v1");
    const updatedSampling = await store.updateProviderConfig("cbr-test", {
      defaultEffort: "max",
      temperature: 1.0,
      topP: 0.95,
    });
    assert.equal(updatedSampling.config.defaultEffort, "max");
    assert.equal(updatedSampling.config.temperature, 1.0);
    assert.equal(updatedSampling.config.topP, 0.95);

    await assert.rejects(
      () => store.updateProviderConfig("cbr-test", { temperature: 2.5 }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () => store.updateProviderConfig("cbr-test", { topP: 0 }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () => store.updateProviderConfig("cbr-test", { topP: 1.2 }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    const clearedSampling = await store.updateProviderConfig("cbr-test", {
      temperature: null,
      topP: null,
    });
    assert.equal(clearedSampling.config.temperature, undefined);
    assert.equal(clearedSampling.config.topP, undefined);
    await store.removeProvider("cbr-test");

    // removeProvider deletes both DB row and sealed secrets.
    await store.removeProvider("ant-main");
    assert.equal(await store.getProvider("ant-main"), null);
    const remainingSecrets =
      await sql`SELECT * FROM thermite_secrets WHERE scope = 'provider:ant-main'`;
    assert.equal(remainingSecrets.length, 0);
    await assert.rejects(
      () => store.resolveCredentials("ant-main"),
      (err) => isThermiteError(err) && err.code === "NOT_FOUND",
    );
  } finally {
    await cleanup();
  }
});
