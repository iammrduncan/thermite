import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import {
  createControlServer,
  type ProviderRecord,
  type ProviderSignInPollResult,
  type PublicSignInState,
} from "../src/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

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
  return `${header}.${payload}.test-signature`;
}

function sha256B64Url(input: string): string {
  return createHash("sha256").update(input).digest("base64url");
}

async function setupServer(oauthFetch: typeof fetch, now?: () => number) {
  const dir = await mkdtemp(join(tmpdir(), "thermite-signin-"));
  const sql = await createTestPgSql();
  const ctl = await createControlServer({
    sql,
    port: 0,
    secretKeyPath: join(dir, "secret.key"),
    noAuthLoopback: false,
    oauthFetch,
    now,
  });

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
  const viewerTok = await ownerClient.call("tokens.create", {
    label: "signin-viewer",
    principalKind: "operator_token",
    profile: "viewer",
  });

  const ownerJson = { cookie: ownerCookie, "content-type": "application/json" };
  const ownerAuth = { cookie: ownerCookie };
  const viewerJson = {
    authorization: `Bearer ${viewerTok.token}`,
    "content-type": "application/json",
  };
  const viewerAuth = { authorization: `Bearer ${viewerTok.token}` };

  return {
    ctl,
    sql,
    ownerJson,
    ownerAuth,
    viewerJson,
    viewerAuth,
    cleanup: async () => {
      await ctl.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("provider sign-in: authz rejects unauthenticated (401), viewer (403), and internal roles (403)", async () => {
  const { ctl, ownerJson, viewerJson, viewerAuth, cleanup } = await setupServer(async () => {
    throw new Error("unexpected fetch");
  });
  try {
    // Unauthenticated rejected with 401
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/providers/signin/start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "openrouter" }),
        })
      ).status,
      401,
    );
    assert.equal((await fetch(`${ctl.url}/v1/providers/signin/some-id`)).status, 401);
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/providers/signin/some-id/finish`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "abc" }),
        })
      ).status,
      401,
    );
    assert.equal(
      (await fetch(`${ctl.url}/v1/providers/signin/some-id`, { method: "DELETE" })).status,
      401,
    );

    // Viewer rejected with 403 on all sign-in endpoints
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/providers/signin/start`, {
          method: "POST",
          headers: viewerJson,
          body: JSON.stringify({ kind: "openrouter" }),
        })
      ).status,
      403,
    );
    assert.equal(
      (await fetch(`${ctl.url}/v1/providers/signin/some-id`, { headers: viewerAuth })).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/providers/signin/some-id/finish`, {
          method: "POST",
          headers: viewerJson,
          body: JSON.stringify({ code: "abc" }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/providers/signin/some-id`, {
          method: "DELETE",
          headers: viewerAuth,
        })
      ).status,
      403,
    );

    // Internal role rejected with 403 even with owner cookie
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/providers/signin/start`, {
          method: "POST",
          headers: { ...ownerJson, "x-thermite-internal-role": "run_worker" },
          body: JSON.stringify({ kind: "openrouter" }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/providers/signin/callback?session=abc&code=123`, {
          headers: { "x-thermite-internal-role": "run_advisor" },
        })
      ).status,
      403,
    );

    // Callback without auth is reachable (matched BEFORE /:id) and returns CSP-locked static error HTML
    const badCb = await fetch(
      `${ctl.url}/v1/providers/signin/callback?session=nonexistent&error=%3Cscript%3Ealert(1)%3C/script%3E`,
    );
    assert.equal(badCb.status, 400);
    assert.equal(badCb.headers.get("content-security-policy"), "default-src 'none'");
    assert.equal(badCb.headers.get("x-content-type-options"), "nosniff");
    assert.match(badCb.headers.get("content-type") ?? "", /^text\/html/i);
    const badHtml = await badCb.text();
    assert.equal(badHtml.includes("<script>"), false);
    assert.equal(badHtml.includes("alert(1)"), false);
  } finally {
    await cleanup();
  }
});

test("provider sign-in: openai-chatgpt device code (pending -> done) and paste fallback without leaking secrets", async () => {
  const cgJwtDevice = makeFakeJwt({
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-cg-dev-1" },
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const cgJwtPaste = makeFakeJwt({
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-cg-paste-2" },
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const secretDevAuthId = "secret-cg-device-auth-id-98765";
  const secretRefreshDev = "test-cg-refresh-device-secret";
  const secretRefreshPaste = "test-cg-refresh-paste-secret";

  let devicePolls = 0;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
      return jsonRes({
        user_code: "CHAT-1234",
        device_auth_id: secretDevAuthId,
        interval: 3,
      });
    }
    if (url === "https://auth.openai.com/api/accounts/deviceauth/token") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      assert.equal(body.device_auth_id, secretDevAuthId);
      assert.equal(body.user_code, "CHAT-1234");
      devicePolls += 1;
      if (devicePolls === 1) return jsonRes({ error: "pending" }, 404);
      return jsonRes({
        authorization_code: "cg-dev-auth-code",
        code_verifier: "cg-dev-verifier",
      });
    }
    if (url === "https://auth.openai.com/oauth/token") {
      const form = new URLSearchParams(String(init?.body ?? ""));
      assert.equal(form.get("grant_type"), "authorization_code");
      if (form.get("code") === "cg-dev-auth-code") {
        assert.equal(form.get("code_verifier"), "cg-dev-verifier");
        return jsonRes({
          access_token: cgJwtDevice,
          refresh_token: secretRefreshDev,
          expires_in: 3600,
        });
      }
      assert.equal(form.get("code"), "cg-paste-code-77");
      return jsonRes({
        access_token: cgJwtPaste,
        refresh_token: secretRefreshPaste,
        expires_in: 3600,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const { ctl, sql, ownerJson, ownerAuth, cleanup } = await setupServer(mockFetch);
  try {
    // 1. Device code flow: start -> pending -> done
    const startRes = await fetch(`${ctl.url}/v1/providers/signin/start`, {
      method: "POST",
      headers: ownerJson,
      body: JSON.stringify({ kind: "openai-chatgpt", name: "My ChatGPT Plan" }),
    });
    assert.equal(startRes.status, 200);
    const startText = await startRes.text();
    assert.equal(startText.includes(secretDevAuthId), false, "must never leak deviceAuthId");
    const { signIn } = JSON.parse(startText) as { signIn: PublicSignInState };
    assert.equal(signIn.kind, "openai-chatgpt");
    assert.equal(signIn.way, "device");
    assert.equal(signIn.userCode, "CHAT-1234");
    assert.equal(signIn.verificationUrl, "https://auth.openai.com/codex/device");
    assert.equal(signIn.intervalMs, 3000);
    assert.equal(signIn.supportsPasteFallback, true);
    assert.equal("deviceAuthId" in signIn, false);

    // 1st poll: pending
    const poll1Res = await fetch(`${ctl.url}/v1/providers/signin/${signIn.id}`, {
      headers: ownerAuth,
    });
    assert.equal(poll1Res.status, 200);
    const poll1Text = await poll1Res.text();
    assert.equal(poll1Text.includes(secretDevAuthId), false);
    const poll1 = JSON.parse(poll1Text) as ProviderSignInPollResult;
    assert.equal(poll1.status, "pending");
    assert.equal(poll1.signIn?.userCode, "CHAT-1234");

    // 2nd poll: done + sealed credentials
    const poll2Res = await fetch(`${ctl.url}/v1/providers/signin/${signIn.id}`, {
      headers: ownerAuth,
    });
    assert.equal(poll2Res.status, 200);
    const poll2Text = await poll2Res.text();
    for (const secret of [secretDevAuthId, cgJwtDevice, secretRefreshDev]) {
      assert.equal(poll2Text.includes(secret), false, "poll response must never leak secrets");
    }
    const poll2 = JSON.parse(poll2Text) as ProviderSignInPollResult;
    assert.equal(poll2.status, "done");
    assert.equal(poll2.provider?.kind, "openai-chatgpt");
    assert.equal(poll2.provider?.name, "My ChatGPT Plan");
    assert.equal(poll2.provider?.authKind, "chatgpt_plan");
    assert.equal(poll2.provider?.hasSecret, true);

    assert.ok(ctl.providerStore);
    const devCreds = await ctl.providerStore.resolveCredentials(poll2.provider?.id ?? "");
    assert.equal(devCreds.accessToken, cgJwtDevice);
    assert.equal(devCreds.refreshToken, secretRefreshDev);
    assert.equal(devCreds.accountId, "acct-cg-dev-1");
    assert.ok(typeof devCreds.expiresAt === "number");

    // 2. Paste fallback flow
    const pasteStartRes = await fetch(`${ctl.url}/v1/providers/signin/start`, {
      method: "POST",
      headers: ownerJson,
      body: JSON.stringify({ kind: "openai-chatgpt", way: "paste", name: "ChatGPT Paste" }),
    });
    assert.equal(pasteStartRes.status, 200);
    const pasteStart = (await pasteStartRes.json()) as { signIn: PublicSignInState };
    assert.equal(pasteStart.signIn.way, "paste");
    assert.equal(pasteStart.signIn.supportsDeviceFallback, true);
    assert.ok(pasteStart.signIn.url?.startsWith("https://auth.openai.com/oauth/authorize?"));
    assert.equal("verifier" in pasteStart.signIn, false);
    assert.equal("state" in pasteStart.signIn, false);

    const state = new URL(pasteStart.signIn.url ?? "").searchParams.get("state") ?? "";
    assert.ok(state.length > 0);
    const pastedUrl = `http://localhost:1455/auth/callback?code=cg-paste-code-77&state=${encodeURIComponent(state)}`;

    const finRes = await fetch(`${ctl.url}/v1/providers/signin/${pasteStart.signIn.id}/finish`, {
      method: "POST",
      headers: ownerJson,
      body: JSON.stringify({ code: pastedUrl }),
    });
    assert.equal(finRes.status, 200);
    const finText = await finRes.text();
    assert.equal(finText.includes(cgJwtPaste), false);
    assert.equal(finText.includes(secretRefreshPaste), false);
    const fin = JSON.parse(finText) as { status: string; provider: ProviderRecord };
    assert.equal(fin.status, "done");
    assert.equal(fin.provider.kind, "openai-chatgpt");
    assert.equal(fin.provider.name, "ChatGPT Paste");
    assert.equal(fin.provider.hasSecret, true);

    const pasteCreds = await ctl.providerStore.resolveCredentials(fin.provider.id);
    assert.equal(pasteCreds.accessToken, cgJwtPaste);
    assert.equal(pasteCreds.refreshToken, secretRefreshPaste);
    assert.equal(pasteCreds.accountId, "acct-cg-paste-2");

    // Raw DB rows must never contain tokens
    const rawTable = JSON.stringify(await sql`SELECT * FROM thermite_providers`);
    for (const secret of [cgJwtDevice, cgJwtPaste, secretRefreshDev, secretRefreshPaste]) {
      assert.equal(rawTable.includes(secret), false);
    }
  } finally {
    await cleanup();
  }
});

test("provider sign-in: grok device code (with accountId) and paste fallback", async () => {
  const secretGrokDeviceCode = "secret-grok-device-code-555";
  let polls = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === "https://auth.x.ai/oauth2/device/code") {
      return jsonRes({
        device_code: secretGrokDeviceCode,
        user_code: "GROK-4242",
        verification_uri: "https://accounts.x.ai/device",
        verification_uri_complete: "https://accounts.x.ai/device?user_code=GROK-4242",
        expires_in: 600,
        interval: 4,
      });
    }
    if (url === "https://auth.x.ai/oauth2/token") {
      const form = new URLSearchParams(String(init?.body ?? ""));
      if (form.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code") {
        assert.equal(form.get("device_code"), secretGrokDeviceCode);
        polls += 1;
        if (polls === 1) return jsonRes({ error: "authorization_pending" }, 400);
        return jsonRes({
          access_token: "test-grok-access-dev",
          refresh_token: "test-grok-refresh-dev",
          expires_in: 3600,
        });
      }
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.equal(form.get("code"), "grok-paste-code-9");
      return jsonRes({
        access_token: "test-grok-access-paste",
        refresh_token: "test-grok-refresh-paste",
        expires_in: 3600,
      });
    }
    if (url === "https://auth.x.ai/oauth2/userinfo") {
      const auth = new Headers(init?.headers).get("authorization");
      if (auth === "Bearer test-grok-access-dev") return jsonRes({ sub: "grok-account-dev-1" });
      if (auth === "Bearer test-grok-access-paste") return jsonRes({ sub: "grok-account-paste-2" });
      return jsonRes({ error: "unauthorized" }, 401);
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const { ctl, ownerJson, ownerAuth, cleanup } = await setupServer(mockFetch);
  try {
    // 1. Device code flow
    const startRes = await fetch(`${ctl.url}/v1/providers/signin/start`, {
      method: "POST",
      headers: ownerJson,
      body: JSON.stringify({ kind: "grok" }),
    });
    assert.equal(startRes.status, 200);
    const startText = await startRes.text();
    assert.equal(startText.includes(secretGrokDeviceCode), false);
    const { signIn } = JSON.parse(startText) as { signIn: PublicSignInState };
    assert.equal(signIn.kind, "grok");
    assert.equal(signIn.way, "device");
    assert.equal(signIn.userCode, "GROK-4242");
    assert.equal(signIn.verificationUrl, "https://accounts.x.ai/device?user_code=GROK-4242");
    assert.equal(signIn.intervalMs, 4000);
    assert.equal(signIn.supportsPasteFallback, true);
    assert.equal("deviceCode" in signIn, false);

    const p1 = (await (
      await fetch(`${ctl.url}/v1/providers/signin/${signIn.id}`, { headers: ownerAuth })
    ).json()) as ProviderSignInPollResult;
    assert.equal(p1.status, "pending");

    const p2Res = await fetch(`${ctl.url}/v1/providers/signin/${signIn.id}`, {
      headers: ownerAuth,
    });
    const p2Text = await p2Res.text();
    assert.equal(p2Text.includes("test-grok-access-dev"), false);
    assert.equal(p2Text.includes("test-grok-refresh-dev"), false);
    const p2 = JSON.parse(p2Text) as ProviderSignInPollResult;
    assert.equal(p2.status, "done");
    assert.equal(p2.provider?.kind, "grok");
    assert.equal(p2.provider?.authKind, "grok_plan");

    assert.ok(ctl.providerStore);
    const devCreds = await ctl.providerStore.resolveCredentials(p2.provider?.id ?? "");
    assert.equal(devCreds.accessToken, "test-grok-access-dev");
    assert.equal(devCreds.refreshToken, "test-grok-refresh-dev");
    assert.equal(devCreds.accountId, "grok-account-dev-1");

    // 2. Paste fallback flow
    const pasteStart = (await (
      await fetch(`${ctl.url}/v1/providers/signin/start`, {
        method: "POST",
        headers: ownerJson,
        body: JSON.stringify({ kind: "grok", way: "paste", name: "Grok Paste" }),
      })
    ).json()) as { signIn: PublicSignInState };
    assert.equal(pasteStart.signIn.way, "paste");
    assert.equal(pasteStart.signIn.supportsDeviceFallback, true);
    const authUrl = new URL(pasteStart.signIn.url ?? "");
    const state = authUrl.searchParams.get("state") ?? "";
    const redirectUri = authUrl.searchParams.get("redirect_uri") ?? "";
    assert.ok(state && redirectUri.startsWith("http://127.0.0.1:"));

    const finRes = await fetch(`${ctl.url}/v1/providers/signin/${pasteStart.signIn.id}/finish`, {
      method: "POST",
      headers: ownerJson,
      body: JSON.stringify({
        code: `${redirectUri}?code=grok-paste-code-9&state=${encodeURIComponent(state)}`,
      }),
    });
    assert.equal(finRes.status, 200);
    const fin = (await finRes.json()) as { status: string; provider: ProviderRecord };
    assert.equal(fin.status, "done");
    assert.equal(fin.provider.kind, "grok");
    assert.equal(fin.provider.name, "Grok Paste");

    const pasteCreds = await ctl.providerStore.resolveCredentials(fin.provider.id);
    assert.equal(pasteCreds.accessToken, "test-grok-access-paste");
    assert.equal(pasteCreds.refreshToken, "test-grok-refresh-paste");
    assert.equal(pasteCreds.accountId, "grok-account-paste-2");
  } finally {
    await cleanup();
  }
});

test("provider sign-in: vercel device code (pending -> slow_down -> AI Gateway key + OAuth fallback + error)", async () => {
  const clock = 1_750_000_000_000;
  let scenario: "gateway-key" | "oauth-fallback" | "denied" = "gateway-key";
  let polls = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === "https://api.vercel.com/login/oauth/device-authorization") {
      const form = new URLSearchParams(String(init?.body ?? ""));
      assert.equal(form.get("client_id"), "cl_HYyOPBNtFMfHhaUn9L4QPfTZz6TP47bp");
      return jsonRes({
        device_code: `secret-vc-dev-${scenario}`,
        user_code: "VCL-8888",
        verification_uri: "https://vercel.com/device",
        verification_uri_complete: "https://vercel.com/device?user_code=VCL-8888",
        expires_in: 300,
        interval: 2,
      });
    }
    if (url === "https://api.vercel.com/login/oauth/token") {
      const form = new URLSearchParams(String(init?.body ?? ""));
      assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
      if (scenario === "denied") return jsonRes({ error: "access_denied" }, 400);
      polls += 1;
      if (scenario === "gateway-key") {
        if (polls === 1) return jsonRes({ error: "authorization_pending" }, 400);
        if (polls === 2) return jsonRes({ error: "slow_down" }, 400);
      }
      return jsonRes({
        access_token: "test-vc-oauth-access-1",
        refresh_token: "test-vc-oauth-refresh-1",
        expires_in: 3600,
      });
    }
    if (url === "https://api.vercel.com/v1/api-keys") {
      assert.equal(
        new Headers(init?.headers).get("authorization"),
        "Bearer test-vc-oauth-access-1",
      );
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      assert.equal(body.purpose, "ai-gateway");
      assert.equal(body.name, "Thermite");
      if (scenario === "oauth-fallback") return jsonRes({ error: "forbidden" }, 403);
      return jsonRes({ apiKeyString: "test-vc-ai-gateway-key-99" });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const { ctl, ownerJson, ownerAuth, cleanup } = await setupServer(mockFetch, () => clock);
  try {
    // Catalog entry for vercel must expose BOTH signIn:true AND connect:"key" ("Or use a key")
    const catRes = await fetch(`${ctl.url}/v1/providers/catalog`, { headers: ownerAuth });
    const cat = (await catRes.json()) as {
      providers: Array<{
        id: string;
        group: string;
        connect: string;
        signIn?: boolean;
        modelsDev?: string | string[];
      }>;
    };
    const vercelCat = cat.providers.find((p) => p.id === "vercel");
    assert.equal(vercelCat?.group, "sign-in");
    assert.equal(vercelCat?.connect, "key");
    assert.equal(vercelCat?.signIn, true);
    assert.equal(cat.providers.find((p) => p.id === "openai-chatgpt")?.connect, "device");
    assert.equal(cat.providers.find((p) => p.id === "openai-chatgpt")?.modelsDev, "chatgpt");
    assert.equal(cat.providers.find((p) => p.id === "google")?.modelsDev, "gemini");
    assert.equal(cat.providers.find((p) => p.id === "grok")?.connect, "device");

    // 1. Happy path: pending -> slow_down (+5000ms) -> access_token -> AI Gateway key sealed
    const startRes = await fetch(`${ctl.url}/v1/providers/signin/start`, {
      method: "POST",
      headers: ownerJson,
      body: JSON.stringify({ kind: "vercel", name: "Vercel GW" }),
    });
    assert.equal(startRes.status, 200);
    const startText = await startRes.text();
    assert.equal(startText.includes("secret-vc-dev-gateway-key"), false);
    const { signIn } = JSON.parse(startText) as { signIn: PublicSignInState };
    assert.equal(signIn.way, "device");
    assert.equal(signIn.userCode, "VCL-8888");
    assert.equal(signIn.intervalMs, 2000);
    assert.equal(signIn.expiresAt, clock + 300_000);

    const poll1 = (await (
      await fetch(`${ctl.url}/v1/providers/signin/${signIn.id}`, { headers: ownerAuth })
    ).json()) as ProviderSignInPollResult;
    assert.equal(poll1.status, "pending");
    assert.equal(poll1.signIn?.intervalMs, 2000);

    const poll2 = (await (
      await fetch(`${ctl.url}/v1/providers/signin/${signIn.id}`, { headers: ownerAuth })
    ).json()) as ProviderSignInPollResult;
    assert.equal(poll2.status, "pending");
    assert.equal(poll2.signIn?.intervalMs, 7000);

    const poll3Res = await fetch(`${ctl.url}/v1/providers/signin/${signIn.id}`, {
      headers: ownerAuth,
    });
    const poll3Text = await poll3Res.text();
    assert.equal(poll3Text.includes("test-vc-ai-gateway-key-99"), false);
    assert.equal(poll3Text.includes("test-vc-oauth-access-1"), false);
    const poll3 = JSON.parse(poll3Text) as ProviderSignInPollResult;
    assert.equal(poll3.status, "done");
    assert.equal(poll3.provider?.kind, "vercel");
    assert.equal(poll3.provider?.authKind, "gateway");
    assert.equal(poll3.provider?.apiShape, "gateway");
    assert.equal(poll3.provider?.hasSecret, true);

    assert.ok(ctl.providerStore);
    const gwCreds = await ctl.providerStore.resolveCredentials(poll3.provider?.id ?? "");
    assert.deepEqual(gwCreds, { apiKey: "test-vc-ai-gateway-key-99" });

    // 2. Fallback to OAuth tokens when /v1/api-keys fails
    scenario = "oauth-fallback";
    const fbStart = (await (
      await fetch(`${ctl.url}/v1/providers/signin/start`, {
        method: "POST",
        headers: ownerJson,
        body: JSON.stringify({ kind: "vercel", name: "Vercel OAuth Fallback" }),
      })
    ).json()) as { signIn: PublicSignInState };
    const fbPoll = (await (
      await fetch(`${ctl.url}/v1/providers/signin/${fbStart.signIn.id}`, { headers: ownerAuth })
    ).json()) as ProviderSignInPollResult;
    assert.equal(fbPoll.status, "done");
    const fbCreds = await ctl.providerStore.resolveCredentials(fbPoll.provider?.id ?? "");
    assert.equal(fbCreds.accessToken, "test-vc-oauth-access-1");
    assert.equal(fbCreds.refreshToken, "test-vc-oauth-refresh-1");
    assert.equal(fbCreds.expiresAt, clock + 3_600_000);

    // 3. access_denied marks session error
    scenario = "denied";
    const denyStart = (await (
      await fetch(`${ctl.url}/v1/providers/signin/start`, {
        method: "POST",
        headers: ownerJson,
        body: JSON.stringify({ kind: "vercel" }),
      })
    ).json()) as { signIn: PublicSignInState };
    const denyPoll = (await (
      await fetch(`${ctl.url}/v1/providers/signin/${denyStart.signIn.id}`, { headers: ownerAuth })
    ).json()) as ProviderSignInPollResult;
    assert.equal(denyPoll.status, "error");
    assert.match(denyPoll.error ?? "", /denied/i);
  } finally {
    await cleanup();
  }
});

test("provider sign-in: openrouter PKCE redirect callback (single-use CSP HTML) and paste fallback + cancel", async () => {
  const seenChallenges = new Map<string, string>();
  let exchangeCount = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    assert.equal(url, "https://openrouter.ai/api/v1/auth/keys");
    exchangeCount += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
    assert.equal(body.code_challenge_method, "S256");
    const expectedChallenge = seenChallenges.get(body.code ?? "");
    assert.ok(expectedChallenge, `unexpected OpenRouter code ${body.code}`);
    assert.equal(sha256B64Url(body.code_verifier ?? ""), expectedChallenge);
    return jsonRes({ key: `test-openrouter-key-${body.code}` });
  };

  const { ctl, ownerJson, ownerAuth, cleanup } = await setupServer(mockFetch);
  try {
    // 1. Redirect flow via browser callback (no cookies required!)
    const startRes = await fetch(`${ctl.url}/v1/providers/signin/start`, {
      method: "POST",
      headers: ownerJson,
      body: JSON.stringify({
        kind: "openrouter",
        name: "OpenRouter Redirect",
        callbackOrigin: ctl.url,
      }),
    });
    assert.equal(startRes.status, 200);
    const { signIn } = (await startRes.json()) as { signIn: PublicSignInState };
    assert.equal(signIn.way, "redirect");
    assert.equal(signIn.supportsPasteFallback, true);
    assert.ok(signIn.id.length >= 32, "session id must have >= 192 bits of entropy");
    const authUrl = new URL(signIn.url ?? "");
    assert.equal(authUrl.origin, "https://openrouter.ai");
    assert.equal(authUrl.pathname, "/auth");
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    const cbUrl = new URL(authUrl.searchParams.get("callback_url") ?? "");
    assert.equal(cbUrl.origin, ctl.url);
    assert.equal(cbUrl.pathname, "/v1/providers/signin/callback");
    assert.equal(cbUrl.searchParams.get("session"), signIn.id);
    seenChallenges.set("or-redir-1", authUrl.searchParams.get("code_challenge") ?? "");

    // Poll before callback is pending
    const beforePoll = (await (
      await fetch(`${ctl.url}/v1/providers/signin/${signIn.id}`, { headers: ownerAuth })
    ).json()) as ProviderSignInPollResult;
    assert.equal(beforePoll.status, "pending");

    // Browser hits callback URL (unauthenticated)
    const cbRes = await fetch(
      `${ctl.url}/v1/providers/signin/callback?session=${encodeURIComponent(signIn.id)}&code=or-redir-1`,
    );
    assert.equal(cbRes.status, 200);
    assert.equal(cbRes.headers.get("content-security-policy"), "default-src 'none'");
    assert.equal(cbRes.headers.get("x-content-type-options"), "nosniff");
    assert.match(cbRes.headers.get("content-type") ?? "", /^text\/html/i);
    const cbHtml = await cbRes.text();
    assert.ok(cbHtml.includes("Connected to Thermite — you can close this tab."));

    // Poll sees done + saved sealed apiKey
    const afterPollRes = await fetch(`${ctl.url}/v1/providers/signin/${signIn.id}`, {
      headers: ownerAuth,
    });
    const afterPollText = await afterPollRes.text();
    assert.equal(afterPollText.includes("test-openrouter-key-or-redir-1"), false);
    const afterPoll = JSON.parse(afterPollText) as ProviderSignInPollResult;
    assert.equal(afterPoll.status, "done");
    assert.equal(afterPoll.provider?.kind, "openrouter");
    assert.equal(afterPoll.provider?.name, "OpenRouter Redirect");

    assert.ok(ctl.providerStore);
    const redirCreds = await ctl.providerStore.resolveCredentials(afterPoll.provider?.id ?? "");
    assert.deepEqual(redirCreds, { apiKey: "test-openrouter-key-or-redir-1" });

    // Replaying callback MUST fail (single-use) and NOT re-exchange
    const replayRes = await fetch(
      `${ctl.url}/v1/providers/signin/callback?session=${encodeURIComponent(signIn.id)}&code=or-redir-1`,
    );
    assert.equal(replayRes.status, 400);
    assert.equal(replayRes.headers.get("content-security-policy"), "default-src 'none'");
    assert.equal(exchangeCount, 1);

    // 2. Paste fallback flow with full pasted redirect URL
    const pasteRes = await fetch(`${ctl.url}/v1/providers/signin/start`, {
      method: "POST",
      headers: ownerJson,
      body: JSON.stringify({ kind: "openrouter", way: "paste", name: "OpenRouter Paste" }),
    });
    assert.equal(pasteRes.status, 200);
    const paste = (await pasteRes.json()) as { signIn: PublicSignInState };
    assert.equal(paste.signIn.way, "paste");
    assert.equal(paste.signIn.supportsPasteFallback, false);
    const pasteUrl = new URL(paste.signIn.url ?? "");
    seenChallenges.set("or-paste-2", pasteUrl.searchParams.get("code_challenge") ?? "");

    const finRes = await fetch(`${ctl.url}/v1/providers/signin/${paste.signIn.id}/finish`, {
      method: "POST",
      headers: ownerJson,
      body: JSON.stringify({ code: "http://127.0.0.1/callback?code=or-paste-2" }),
    });
    assert.equal(finRes.status, 200);
    const fin = (await finRes.json()) as { status: string; provider: ProviderRecord };
    assert.equal(fin.status, "done");
    assert.equal(fin.provider.kind, "openrouter");
    assert.equal(fin.provider.name, "OpenRouter Paste");
    assert.deepEqual(await ctl.providerStore.resolveCredentials(fin.provider.id), {
      apiKey: "test-openrouter-key-or-paste-2",
    });

    // 3. DELETE cancels session; subsequent poll returns 404
    const cancelStart = (await (
      await fetch(`${ctl.url}/v1/providers/signin/start`, {
        method: "POST",
        headers: ownerJson,
        body: JSON.stringify({ kind: "openrouter" }),
      })
    ).json()) as { signIn: PublicSignInState };
    const delRes = await fetch(`${ctl.url}/v1/providers/signin/${cancelStart.signIn.id}`, {
      method: "DELETE",
      headers: ownerAuth,
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(await delRes.json(), { cancelled: true });
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/providers/signin/${cancelStart.signIn.id}`, {
          headers: ownerAuth,
        })
      ).status,
      404,
    );
  } finally {
    await cleanup();
  }
});

test("provider sign-in: huggingface hidden when env unset, rejected if started, works when THERMITE_HF_OAUTH_CLIENT_ID set", async () => {
  const prevHfClientId = process.env.THERMITE_HF_OAUTH_CLIENT_ID;
  delete process.env.THERMITE_HF_OAUTH_CLIENT_ID;

  let expectedChallenge = "";
  let expectedRedirect = "";
  let tokenCalls = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    assert.equal(url, "https://huggingface.co/oauth/token");
    tokenCalls += 1;
    const form = new URLSearchParams(String(init?.body ?? ""));
    assert.equal(form.get("grant_type"), "authorization_code");
    assert.equal(form.get("client_id"), "hf-test-oauth-client");
    assert.equal(form.get("redirect_uri"), expectedRedirect);
    assert.equal(form.get("code"), "hf-code-42");
    assert.equal(sha256B64Url(form.get("code_verifier") ?? ""), expectedChallenge);
    return jsonRes({
      access_token: "test-hf-access-token-1",
      refresh_token: "test-hf-refresh-token-1",
      expires_in: 7200,
    });
  };

  const { ctl, ownerJson, ownerAuth, cleanup } = await setupServer(mockFetch);
  try {
    // 1. Unset env: catalog omits signIn on huggingface (stays under group:"key"), start rejects with 400
    const catUnset = (await (
      await fetch(`${ctl.url}/v1/providers/catalog`, { headers: ownerAuth })
    ).json()) as { providers: Array<{ id: string; group: string; signIn?: boolean }> };
    const hfUnset = catUnset.providers.find((p) => p.id === "huggingface");
    assert.equal(hfUnset?.group, "key");
    assert.equal(hfUnset?.signIn, undefined);

    const rejRes = await fetch(`${ctl.url}/v1/providers/signin/start`, {
      method: "POST",
      headers: ownerJson,
      body: JSON.stringify({ kind: "huggingface", callbackOrigin: ctl.url }),
    });
    assert.equal(rejRes.status, 400);
    const rejBody = (await rejRes.json()) as { error: { code: string; message: string } };
    assert.equal(rejBody.error.code, "VALIDATION_ERROR");
    assert.match(rejBody.error.message, /not configured/i);

    // 2. Set THERMITE_HF_OAUTH_CLIENT_ID: catalog includes signIn:true and PKCE redirect flow works
    process.env.THERMITE_HF_OAUTH_CLIENT_ID = "hf-test-oauth-client";
    const catSet = (await (
      await fetch(`${ctl.url}/v1/providers/catalog`, { headers: ownerAuth })
    ).json()) as { providers: Array<{ id: string; signIn?: boolean }> };
    assert.equal(catSet.providers.find((p) => p.id === "huggingface")?.signIn, true);

    const startRes = await fetch(`${ctl.url}/v1/providers/signin/start`, {
      method: "POST",
      headers: ownerJson,
      body: JSON.stringify({
        kind: "huggingface",
        name: "HF Inference",
        callbackOrigin: ctl.url,
      }),
    });
    assert.equal(startRes.status, 200);
    const { signIn } = (await startRes.json()) as { signIn: PublicSignInState };
    assert.equal(signIn.way, "redirect");
    assert.equal(signIn.supportsPasteFallback, true);
    assert.equal("verifier" in signIn, false);
    assert.equal("state" in signIn, false);

    const authUrl = new URL(signIn.url ?? "");
    assert.equal(authUrl.origin, "https://huggingface.co");
    assert.equal(authUrl.pathname, "/oauth/authorize");
    assert.equal(authUrl.searchParams.get("client_id"), "hf-test-oauth-client");
    expectedChallenge = authUrl.searchParams.get("code_challenge") ?? "";
    expectedRedirect = authUrl.searchParams.get("redirect_uri") ?? "";
    assert.equal(expectedRedirect, `${ctl.url}/v1/providers/signin/callback`);
    const state = authUrl.searchParams.get("state") ?? "";
    assert.ok(state.length >= 32);

    // Callback with state + code
    const cbRes = await fetch(
      `${ctl.url}/v1/providers/signin/callback?state=${encodeURIComponent(state)}&code=hf-code-42`,
    );
    assert.equal(cbRes.status, 200);
    assert.equal(cbRes.headers.get("content-security-policy"), "default-src 'none'");
    assert.equal(cbRes.headers.get("x-content-type-options"), "nosniff");
    assert.ok((await cbRes.text()).includes("Connected to Thermite — you can close this tab."));

    const poll = (await (
      await fetch(`${ctl.url}/v1/providers/signin/${signIn.id}`, { headers: ownerAuth })
    ).json()) as ProviderSignInPollResult;
    assert.equal(poll.status, "done");
    assert.equal(poll.provider?.kind, "huggingface");
    assert.equal(poll.provider?.name, "HF Inference");

    assert.ok(ctl.providerStore);
    const creds = await ctl.providerStore.resolveCredentials(poll.provider?.id ?? "");
    assert.equal(creds.accessToken, "test-hf-access-token-1");
    assert.equal(creds.refreshToken, "test-hf-refresh-token-1");
    assert.ok(typeof creds.expiresAt === "number");

    // Replaying same state token fails (single-use)
    const replay = await fetch(
      `${ctl.url}/v1/providers/signin/callback?state=${encodeURIComponent(state)}&code=hf-code-42`,
    );
    assert.equal(replay.status, 400);
    assert.equal(tokenCalls, 1);

    // Also verify POST /v1/providers accepts ProviderConnectPayload extras (fields/modelIds/contextWindow) into config
    const customRes = await fetch(`${ctl.url}/v1/providers`, {
      method: "POST",
      headers: ownerJson,
      body: JSON.stringify({
        kind: "local-openai",
        name: "Custom LAN",
        baseUrl: "http://192.0.2.20:8080/v1",
        fields: { region: "rack-1" },
        modelIds: ["qwen3-32b", "deepseek-r1"],
        contextWindow: 65536,
      }),
    });
    assert.equal(customRes.status, 200);
    const customBody = (await customRes.json()) as { provider: ProviderRecord };
    assert.deepEqual(customBody.provider.config, {
      region: "rack-1",
      modelIds: ["qwen3-32b", "deepseek-r1"],
      contextWindow: 65536,
    });
  } finally {
    if (prevHfClientId === undefined) delete process.env.THERMITE_HF_OAUTH_CLIENT_ID;
    else process.env.THERMITE_HF_OAUTH_CLIENT_ID = prevHfClientId;
    await cleanup();
  }
});

test("provider sign-in: enforces 64-session bound and sweeps expired sessions", async () => {
  let clock = 1_750_000_000_000;
  const { ctl, ownerJson, ownerAuth, cleanup } = await setupServer(
    async () => {
      throw new Error("unexpected fetch");
    },
    () => clock,
  );
  try {
    const ids: string[] = [];
    for (let i = 0; i < 64; i += 1) {
      const res = await fetch(`${ctl.url}/v1/providers/signin/start`, {
        method: "POST",
        headers: ownerJson,
        body: JSON.stringify({ kind: "openrouter", way: "paste" }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { signIn: PublicSignInState };
      ids.push(body.signIn.id);
    }

    // 65th concurrent session is rejected with 429 RATE_LIMITED
    const overflow = await fetch(`${ctl.url}/v1/providers/signin/start`, {
      method: "POST",
      headers: ownerJson,
      body: JSON.stringify({ kind: "openrouter", way: "paste" }),
    });
    assert.equal(overflow.status, 429);

    // Advancing past TTL sweeps expired sessions, allowing a new session and returning 404 for expired ones
    clock += 16 * 60_000;
    const afterExpiry = await fetch(`${ctl.url}/v1/providers/signin/${ids[0]}`, {
      headers: ownerAuth,
    });
    assert.equal(afterExpiry.status, 404);

    const fresh = await fetch(`${ctl.url}/v1/providers/signin/start`, {
      method: "POST",
      headers: ownerJson,
      body: JSON.stringify({ kind: "openrouter", way: "paste" }),
    });
    assert.equal(fresh.status, 200);
  } finally {
    await cleanup();
  }
});
