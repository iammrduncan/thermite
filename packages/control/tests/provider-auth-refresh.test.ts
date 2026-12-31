import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import { ThermiteError } from "@thermite/core/errors";
import { classifyModelTurnError, classifyTrialError } from "../src/engine/recovery.ts";
import {
  createControlServer,
  createProviderAuthCoordinator,
  createProviderModelCache,
  createProviderStore,
  createSecretsStore,
  migrateControlDb,
  type ProviderSignInPollResult,
  type PublicSignInState,
} from "../src/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

function must<T>(v: T | null | undefined, label = "value"): T {
  assert.ok(v !== null && v !== undefined, `Expected ${label} to be defined`);
  return v;
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeFakeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" }), "utf8").toString(
    "base64url",
  );
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  return `${header}.${payload}.test-sig`;
}

function makeChatgptJwt(expSec: number, accountId = "acct_test_1"): string {
  return makeFakeJwt({
    exp: expSec,
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
  });
}

test("recovery classifies OAuth HTTP 400 refresh failures as provider_auth and 5xx/429 as transient", () => {
  const chatgpt400 = Object.assign(new Error("ChatGPT token refresh failed with HTTP 400"), {
    code: "LIBFX_CHATGPT_REFRESH_FAILED",
    status: 400,
  });
  assert.deepEqual(classifyTrialError(chatgpt400), {
    kind: "hard",
    reason: "provider_auth",
    tag: "provider_auth",
  });
  assert.deepEqual(classifyModelTurnError(chatgpt400), {
    reason: "provider_auth",
    tag: "provider_auth",
  });

  const grok400 = Object.assign(new Error("Grok token refresh failed with HTTP 400"), {
    code: "LIBFX_GROK_REFRESH_FAILED",
    status: 400,
  });
  assert.deepEqual(classifyTrialError(grok400), {
    kind: "hard",
    reason: "provider_auth",
    tag: "provider_auth",
  });

  const grokAcctChanged = Object.assign(
    new Error("The refreshed Grok token belongs to a different account"),
    { code: "LIBFX_GROK_ACCOUNT_CHANGED" },
  );
  assert.deepEqual(classifyTrialError(grokAcctChanged), {
    kind: "hard",
    reason: "provider_auth",
    tag: "provider_auth",
  });

  const invalidGrant = new Error("OAuth refresh failed: HTTP 400 invalid_grant");
  assert.deepEqual(classifyTrialError(invalidGrant), {
    kind: "hard",
    reason: "provider_auth",
    tag: "provider_auth",
  });

  const tokenExpired = new Error("HTTP 400: token_expired");
  assert.deepEqual(classifyTrialError(tokenExpired), {
    kind: "hard",
    reason: "provider_auth",
    tag: "provider_auth",
  });

  const reused = new Error("HTTP 400: refresh_token_reused");
  assert.deepEqual(classifyTrialError(reused), {
    kind: "hard",
    reason: "provider_auth",
    tag: "provider_auth",
  });

  // Transient upstream 503 during refresh MUST stay transient, not permanently pause as provider_auth.
  const transient503 = Object.assign(new Error("ChatGPT token refresh failed with HTTP 503"), {
    code: "LIBFX_CHATGPT_REFRESH_FAILED",
    status: 503,
  });
  assert.deepEqual(classifyTrialError(transient503), {
    kind: "transient",
    reason: "transient_stream",
  });
});

test("ProviderAuthCoordinator refreshes proactively, serializes concurrent refreshes with 1 upstream POST, and handles 401 retry + terminal invalid_grant", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-auth-coord-"));
  const sql = await createTestPgSql();
  await migrateControlDb(sql);
  const secrets = await createSecretsStore(sql, join(dir, "secret.key"));
  const store = createProviderStore(sql, secrets);
  let nowMs = Date.now();
  const modelCache = createProviderModelCache({ now: () => nowMs });

  try {
    // Reject spoofed `_auth` in user config writes and providers.update
    await assert.rejects(
      () =>
        store.connectProvider({
          kind: "anthropic",
          apiKey: "example-key-1",
          config: { _auth: { status: "ok", checkedAt: "2026-12-16T00:00:00.000Z" } },
        }),
      (err: unknown) => err instanceof ThermiteError && err.code === "VALIDATION_ERROR",
    );

    const expiredJwt = makeChatgptJwt(Math.floor(nowMs / 1000) + 60); // within 5m skew
    const rotatedJwt1 = makeChatgptJwt(Math.floor(nowMs / 1000) + 7200);
    const rotatedJwt2 = makeChatgptJwt(Math.floor(nowMs / 1000) + 14400);
    const prov = await store.connectProvider({
      kind: "openai-chatgpt",
      name: "ChatGPT Plan",
      accessToken: expiredJwt,
      refreshToken: "rt-initial-token",
      accountId: "acct_test_1",
      expiresAt: nowMs + 60_000,
    });

    let refreshPosts = 0;
    let refreshMode: "ok1" | "ok2" | "503" | "invalid_grant" = "ok1";
    const mockFetch: typeof fetch = async (input, init) => {
      const u = String(input);
      if (u.endsWith("/oauth/token")) {
        refreshPosts += 1;
        await new Promise((r) => setTimeout(r, 25));
        if (refreshMode === "503") {
          return jsonRes({ error: "server_error" }, 503);
        }
        if (refreshMode === "invalid_grant") {
          return jsonRes({ error: "invalid_grant" }, 400);
        }
        const tok = refreshMode === "ok1" ? rotatedJwt1 : rotatedJwt2;
        const rt = refreshMode === "ok1" ? "rt-rotated-1" : "rt-rotated-2";
        return jsonRes({ access_token: tok, refresh_token: rt, expires_in: 7200 });
      }
      if (u.includes("/backend-api/codex/models")) {
        const authHdr = new Headers(init?.headers).get("authorization") ?? "";
        if (authHdr === `Bearer ${rotatedJwt2}`) {
          return jsonRes({ models: [{ slug: "gpt-5.4" }, { slug: "gpt-5.3-codex" }] });
        }
        if (authHdr === `Bearer ${rotatedJwt1}`) {
          return jsonRes({ error: "token_expired" }, 401);
        }
        return jsonRes({ error: "unauthorized" }, 401);
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    const coord = createProviderAuthCoordinator({
      providerStore: store,
      modelCache,
      fetch: mockFetch,
      now: () => nowMs,
    });

    // 1. Concurrent proactive refresh across 3 simultaneous callers must trigger EXACTLY 1 upstream POST
    const [r1, r2, r3] = await Promise.all([
      coord.resolveFreshCredentials(prov),
      coord.resolveFreshCredentials(prov),
      coord.resolveFreshCredentials(prov),
    ]);
    assert.equal(refreshPosts, 1, "Single-flight refresh lock must prevent duplicate token POSTs");
    assert.equal(r1.creds.accessToken, rotatedJwt1);
    assert.equal(r2.creds.accessToken, rotatedJwt1);
    assert.equal(r3.creds.accessToken, rotatedJwt1);
    assert.equal((await store.resolveCredentials(prov.id)).refreshToken, "rt-rotated-1");

    // 1b. Simulated libfx refreshLock racing resolveFreshCredentials: lock holder rotates, waiter skips redundant POST
    const rotatedByLibfx = makeChatgptJwt(Math.floor(nowMs / 1000) + 10_800);
    await store.updateCredentials(prov.id, {
      accessToken: expiredJwt,
      refreshToken: "rt-rotated-1",
      expiresAt: nowMs + 30_000,
    });
    const libfxTask = coord.withRefreshLock(prov.id, async () => {
      await new Promise((r) => setTimeout(r, 25));
      await store.updateCredentials(prov.id, {
        accessToken: rotatedByLibfx,
        refreshToken: "rt-libfx-rotated",
        expiresAt: nowMs + 10_800_000,
      });
    });
    const waiterTask = coord.resolveFreshCredentials(prov);
    const [, waiterRes] = await Promise.all([libfxTask, waiterTask]);
    assert.equal(
      refreshPosts,
      1,
      "Waiter behind libfx refreshLock must reuse refreshed token without extra POST",
    );
    assert.equal(waiterRes.creds.accessToken, rotatedByLibfx);
    assert.equal(waiterRes.refreshed, true);

    // Restore rotatedJwt1 so reactive 401 probe test triggers a fresh rotation to rotatedJwt2
    await store.updateCredentials(prov.id, {
      accessToken: rotatedJwt1,
      refreshToken: "rt-rotated-1",
      expiresAt: nowMs + 7_200_000,
    });

    // 2. Reactive 1x refresh on 401 inside ProviderModelCache.getModels()
    refreshMode = "ok2";
    const modelsRes = await modelCache.getModels(prov, (id) => store.resolveCredentials(id), {
      refresh: true,
      authCoordinator: coord,
      fetch: mockFetch,
      resolveHost: async () => ["203.0.113.10"],
    });
    assert.equal(modelsRes.source, "live");
    assert.ok(modelsRes.models.some((m) => m.id === "gpt-5.4"));
    assert.equal(refreshPosts, 2);
    assert.equal((await store.resolveCredentials(prov.id)).refreshToken, "rt-rotated-2");

    // 3. Transient 503 on refresh must NOT stamp reauth_required
    nowMs += 20_000_000;
    refreshMode = "503";
    await assert.rejects(() => coord.resolveFreshCredentials(prov));
    const after503 = must(await store.getProvider(prov.id), "provider after 503");
    const summary503 = await coord.summarizeAuth(after503);
    assert.equal(summary503.authStatus, "refreshable");
    assert.equal(summary503.authError, undefined);

    // 4. Terminal HTTP 400 invalid_grant stamps reauth_required with scrubbed error (no raw token leak)
    refreshMode = "invalid_grant";
    await assert.rejects(() => coord.resolveFreshCredentials(prov));
    const after400 = must(await store.getProvider(prov.id), "provider after 400");
    const summary400 = await coord.summarizeAuth(after400);
    assert.equal(summary400.authStatus, "reauth_required");
    assert.ok(summary400.authError?.includes("HTTP 400"));
    assert.ok(!summary400.authError?.includes("rt-rotated-2"));
    assert.ok(!summary400.authError?.includes(rotatedJwt2));
  } finally {
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("HTTP control server: in-place OAuth Sign in again, PATCH credentials, authStatus on providers.list, and owner-session security", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-reauth-http-"));
  const sql = await createTestPgSql();
  const nowMs = Date.UTC(2026, 11, 16, 14, 0, 0);

  const oldJwt = makeChatgptJwt(Math.floor(nowMs / 1000) - 600, "acct_orig");
  const freshJwt = makeChatgptJwt(Math.floor(nowMs / 1000) + 86_400, "acct_orig");
  const mockOAuthFetch: typeof fetch = async (input) => {
    const u = String(input);
    if (u.endsWith("/api/accounts/deviceauth/usercode")) {
      return jsonRes({
        device_auth_id: "dev_reauth_1",
        user_code: "REAU-1234",
        interval: 1,
      });
    }
    if (u.endsWith("/api/accounts/deviceauth/token")) {
      return jsonRes({
        authorization_code: "auth_code_reauth_1",
        code_verifier: "verifier_reauth_1",
      });
    }
    if (u.endsWith("/oauth/token")) {
      return jsonRes({
        access_token: freshJwt,
        refresh_token: "rt-reauth-fresh",
        expires_in: 86_400,
      });
    }
    throw new Error(`Unexpected oauthFetch URL: ${u}`);
  };

  const ctl = await createControlServer({
    sql,
    port: 0,
    secretKeyPath: join(dir, "secret.key"),
    noAuthLoopback: false,
    oauthFetch: mockOAuthFetch,
    now: () => nowMs,
  });

  try {
    const boot = await fetch(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "super-secure-password" }),
    });
    assert.equal(boot.status, 201);
    const ownerCookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { cookie: ownerCookie },
    });
    const delegateTok = await ownerClient.call("tokens.create", {
      label: "reauth-delegate",
      principalKind: "delegated_agent",
      profile: "autonomous_delegate",
    });

    const store = must(ctl.providerStore, "providerStore");

    // Seed an existing ChatGPT Plan provider with custom defaults + workspace default + reauth_required
    const chatgpt = await store.connectProvider({
      kind: "openai-chatgpt",
      name: "Work ChatGPT",
      accessToken: oldJwt,
      refreshToken: "rt-revoked",
      accountId: "acct_orig",
      expiresAt: nowMs - 600_000,
      config: { defaultModel: "gpt-5.4", defaultEffort: "high" },
    });
    await store.setWorkspaceDefaultProviderId(chatgpt.id);
    await store.recordAuthState(chatgpt.id, {
      status: "reauth_required",
      checkedAt: new Date(nowMs - 60_000).toISOString(),
      error: "ChatGPT token refresh failed with HTTP 400",
    });

    // Seed an Anthropic API-key provider with reauth_required
    const anth = await store.connectProvider({
      kind: "anthropic",
      name: "Anthropic Prod",
      apiKey: "example-key-old",
      config: { defaultModel: "claude-sonnet-4-6" },
    });
    await store.recordAuthState(anth.id, {
      status: "reauth_required",
      checkedAt: new Date(nowMs - 60_000).toISOString(),
      error: "HTTP 401: invalid_api_key",
    });

    // providers.list exposes non-secret auth health for both
    const listBefore = await ownerClient.call("providers.list", {});
    assert.equal(listBefore.providers.length, 2);
    const cgBefore = must(
      listBefore.providers.find((p) => p.id === chatgpt.id),
      "cgBefore",
    );
    assert.equal(cgBefore.authStatus, "reauth_required");
    assert.equal(cgBefore.authError, "ChatGPT token refresh failed with HTTP 400");
    assert.equal(cgBefore.isDefault, true);
    const anthBefore = must(
      listBefore.providers.find((p) => p.id === anth.id),
      "anthBefore",
    );
    assert.equal(anthBefore.authStatus, "reauth_required");
    assert.equal(anthBefore.authError, "HTTP 401: invalid_api_key");

    // Validation guards on POST /v1/providers/signin/start with providerId
    const unknownRes = await fetch(`${ctl.url}/v1/providers/signin/start`, {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ kind: "openai-chatgpt", providerId: "prv_missing" }),
    });
    assert.equal(unknownRes.status, 404);

    const mismatchRes = await fetch(`${ctl.url}/v1/providers/signin/start`, {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ kind: "grok", providerId: chatgpt.id }),
    });
    assert.equal(mismatchRes.status, 400);

    // Complete in-place Sign in again on ChatGPT Plan
    const startRes = await fetch(`${ctl.url}/v1/providers/signin/start`, {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ kind: "openai-chatgpt", providerId: chatgpt.id, way: "device" }),
    });
    assert.equal(startRes.status, 200);
    const { signIn } = (await startRes.json()) as { signIn: PublicSignInState };
    assert.equal(signIn.userCode, "REAU-1234");

    const pollRes = await fetch(`${ctl.url}/v1/providers/signin/${encodeURIComponent(signIn.id)}`, {
      headers: { cookie: ownerCookie },
    });
    assert.equal(pollRes.status, 200);
    const pollBody = (await pollRes.json()) as ProviderSignInPollResult;
    assert.equal(pollBody.status, "done");
    assert.equal(pollBody.provider?.id, chatgpt.id);

    // Verify in-place preservation (0 duplicate rows, defaults preserved, credentials replaced, auth healed)
    const listAfterSignIn = await ownerClient.call("providers.list", {});
    assert.equal(listAfterSignIn.providers.length, 2);
    const cgAfter = must(
      listAfterSignIn.providers.find((p) => p.id === chatgpt.id),
      "cgAfter",
    );
    assert.equal(cgAfter.name, "Work ChatGPT");
    assert.equal(cgAfter.defaultModel, "gpt-5.4");
    assert.equal(cgAfter.defaultEffort, "high");
    assert.equal(cgAfter.isDefault, true);
    assert.equal(cgAfter.authStatus, "valid");
    assert.equal(cgAfter.authError, undefined);
    const savedCgCreds = await store.resolveCredentials(chatgpt.id);
    assert.equal(savedCgCreds.accessToken, freshJwt);
    assert.equal(savedCgCreds.refreshToken, "rt-reauth-fresh");

    // PATCH /v1/providers/:providerId/credentials security boundaries
    const badHeadersList: Record<string, string>[] = [
      { "content-type": "application/json" }, // unauthenticated -> 401
      {
        "content-type": "application/json",
        authorization: `Bearer ${delegateTok.token}`,
      }, // autonomous_delegate bearer holding settings:* -> 403
      {
        "content-type": "application/json",
        cookie: ownerCookie,
        "x-thermite-internal-role": "run_worker",
      }, // internal agent -> 403
    ];
    for (const badHeaders of badHeadersList) {
      const r = await fetch(`${ctl.url}/v1/providers/${anth.id}/credentials`, {
        method: "PATCH",
        headers: badHeaders,
        body: JSON.stringify({ apiKey: "example-key-hijack" }),
      });
      assert.ok(r.status === 401 || r.status === 403, `Expected 401/403, got ${r.status}`);
    }

    // Reject PATCH /credentials on OAuth plan provider
    const planCredRes = await fetch(`${ctl.url}/v1/providers/${chatgpt.id}/credentials`, {
      method: "PATCH",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ apiKey: "example-key-wrong-type" }),
    });
    assert.equal(planCredRes.status, 400);

    // Owner session succeeds on PATCH /v1/providers/:providerId/credentials for Anthropic
    const rotRes = await fetch(`${ctl.url}/v1/providers/${anth.id}/credentials`, {
      method: "PATCH",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ apiKey: "example-key-rotated-v2" }),
    });
    assert.equal(rotRes.status, 200);
    const rotBody = (await rotRes.json()) as { provider: { id: string; authStatus?: string } };
    assert.equal(rotBody.provider.id, anth.id);
    assert.equal(rotBody.provider.authStatus, "valid");
    assert.equal((await store.resolveCredentials(anth.id)).apiKey, "example-key-rotated-v2");

    const listFinal = await ownerClient.call("providers.list", {});
    const anthFinal = must(
      listFinal.providers.find((p) => p.id === anth.id),
      "anthFinal",
    );
    assert.equal(anthFinal.name, "Anthropic Prod");
    assert.equal(anthFinal.defaultModel, "claude-sonnet-4-6");
    assert.equal(anthFinal.authStatus, "valid");
    assert.equal(anthFinal.authError, undefined);

    // Verify thermite_audit logged providers.credentials_update
    const audits = await sql<{ action: string }>`SELECT action FROM thermite_audit`;
    assert.ok(audits.some((a) => a.action === "providers.credentials_update"));
  } finally {
    await ctl.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("POST /v1/providers/test stamps reauth_required on HTTP 401 and clears it after PATCH /credentials", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-test-probe-401-"));
  const sql = await createTestPgSql();
  const mockUpstream = createServer((req, res) => {
    const auth = req.headers.authorization ?? "";
    if (auth === "Bearer example-valid-local-token") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "local-qwen-32b" }] }));
      return;
    }
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "invalid_api_key" } }));
  });
  await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", () => resolve()));
  const addr = mockUpstream.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  const ctl = await createControlServer({
    sql,
    port: 0,
    secretKeyPath: join(dir, "secret.key"),
    noAuthLoopback: false,
  });

  try {
    const boot = await fetch(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "super-secure-password" }),
    });
    const ownerCookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { cookie: ownerCookie },
    });

    const store = must(ctl.providerStore, "providerStore");
    const localProv = await store.connectProvider({
      kind: "local-openai",
      name: "Local Protected",
      baseUrl,
      apiKey: "example-expired-local-token",
    });

    // 1. Test with rejected key -> ok: false, authStatus: reauth_required persisted on providers.list
    const failRes = await fetch(`${ctl.url}/v1/providers/test`, {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ providerId: localProv.id, kind: "local-openai" }),
    });
    assert.equal(failRes.status, 200);
    const failBody = (await failRes.json()) as { ok: boolean; authStatus?: string; error?: string };
    assert.equal(failBody.ok, false);
    assert.equal(failBody.authStatus, "reauth_required");

    const listedBad = await ownerClient.call("providers.list", {});
    const pBad = must(
      listedBad.providers.find((p) => p.id === localProv.id),
      "pBad",
    );
    assert.equal(pBad.authStatus, "reauth_required");
    assert.ok(pBad.authError?.includes("401"));

    // 2. Rotate key in place -> heals to valid, Test succeeds with live models
    const rot = await fetch(`${ctl.url}/v1/providers/${localProv.id}/credentials`, {
      method: "PATCH",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ apiKey: "example-valid-local-token" }),
    });
    assert.equal(rot.status, 200);

    const okRes = await fetch(`${ctl.url}/v1/providers/test`, {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ providerId: localProv.id, kind: "local-openai" }),
    });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as {
      ok: boolean;
      authStatus?: string;
      models?: Array<{ id: string }>;
    };
    assert.equal(okBody.ok, true);
    assert.equal(okBody.authStatus, "valid");
    assert.ok(okBody.models?.some((m) => m.id === "local-qwen-32b"));

    const listedOk = await ownerClient.call("providers.list", {});
    const pOk = must(
      listedOk.providers.find((p) => p.id === localProv.id),
      "pOk",
    );
    assert.equal(pOk.authStatus, "valid");
    assert.equal(pOk.authError, undefined);

    // 3. Keyless local-openai (hasSecret: false) can add an API key later via PATCH /credentials (#157)
    const keylessProv = await store.connectProvider({
      kind: "local-openai",
      name: "Local Keyless Initially",
      baseUrl,
    });
    assert.equal(keylessProv.hasSecret, false);

    const keylessFail = await fetch(`${ctl.url}/v1/providers/test`, {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ providerId: keylessProv.id, kind: "local-openai" }),
    });
    assert.equal(keylessFail.status, 200);
    const keylessFailBody = (await keylessFail.json()) as { ok: boolean; error?: string };
    assert.equal(keylessFailBody.ok, false);
    assert.ok(keylessFailBody.error?.includes("401"));

    const addKey = await fetch(`${ctl.url}/v1/providers/${keylessProv.id}/credentials`, {
      method: "PATCH",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ apiKey: "example-valid-local-token" }),
    });
    assert.equal(addKey.status, 200);
    const addKeyBody = (await addKey.json()) as {
      provider: { hasSecret: boolean; authStatus?: string };
    };
    assert.equal(addKeyBody.provider.hasSecret, true);
    assert.equal(addKeyBody.provider.authStatus, "valid");

    const keylessHealed = await fetch(`${ctl.url}/v1/providers/test`, {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ providerId: keylessProv.id, kind: "local-openai" }),
    });
    assert.equal(keylessHealed.status, 200);
    const keylessHealedBody = (await keylessHealed.json()) as {
      ok: boolean;
      models?: Array<{ id: string }>;
    };
    assert.equal(keylessHealedBody.ok, true);
    assert.ok(keylessHealedBody.models?.some((m) => m.id === "local-qwen-32b"));
  } finally {
    await ctl.close();
    await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});
