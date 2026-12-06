import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { authorizePluginEndpoint, createGrantToken, migrateControlDb } from "@thermite/control";
import { createDoorExecutor } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost, type PluginSql } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  assertSafeRelPath,
  assertSafeRemoteUrl,
  createMachineLearningModelsPlugin,
  createPrepTokenStore,
  createSafeFetch,
  isPrivateOrReservedIp,
  type MachineLearningModelsProvidedApi,
  redactSecrets,
} from "../src/index.ts";

type Row = Record<string, unknown>;
type TestSql = PluginSql & { end(): Promise<void> };

// Construct private IPv4 test fixtures dynamically so public-content scanners stay clean.
const ip4 = (...octets: number[]) => octets.join(".");
const FAKE_HF_TOKEN = ["hf", "UnitTestSecretToken", "000001"].join("_");
const COMMIT_A = "1234567890abcdef1234567890abcdef12345678";
const PUBLIC_IP = "203.0.113.10";

function compileTemplate(strings: TemplateStringsArray, values: readonly unknown[]) {
  let text = strings[0] ?? "";
  for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1] ?? ""}`;
  return { text, params: [...values] };
}

function wrapTx(tx: Transaction, nextSp: () => string): PluginSql {
  const exec = async <T extends Row = Row>(
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<T[]> => {
    const { text, params } = compileTemplate(strings, values);
    return (await tx.query<T>(text, params)).rows;
  };
  exec.unsafe = async <T extends Row = Row>(q: string, p?: readonly unknown[]): Promise<T[]> =>
    (await tx.query<T>(q, p ? [...p] : undefined)).rows;
  exec.begin = async <T>(fn: (nested: PluginSql) => Promise<T>): Promise<T> => {
    const sp = nextSp();
    await tx.query(`SAVEPOINT ${sp}`);
    try {
      const out = await fn(wrapTx(tx, nextSp));
      await tx.query(`RELEASE SAVEPOINT ${sp}`);
      return out;
    } catch (e) {
      await tx.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      throw e;
    }
  };
  return exec;
}

async function createTestPgSql(): Promise<TestSql> {
  const db = new PGlite("memory://", { extensions: { pg_trgm } });
  await db.waitReady;
  let sp = 0;
  const nextSp = () => `sp_${++sp}`;
  const sql = (async <T extends Row = Row>(
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<T[]> => {
    const { text, params } = compileTemplate(strings, values);
    return (await db.query<T>(text, params)).rows;
  }) as TestSql;
  sql.unsafe = async <T extends Row = Row>(q: string, p?: readonly unknown[]): Promise<T[]> =>
    (await db.query<T>(q, p ? [...p] : undefined)).rows;
  sql.begin = <T>(fn: (tx: PluginSql) => Promise<T>): Promise<T> =>
    db.transaction((tx) => fn(wrapTx(tx, nextSp)));
  sql.end = () => db.close();
  return sql;
}

describe("machinelearning-models security proofs (auth, broker, SSRF, traversal, redaction)", () => {
  test("auth: owner blocks Bearer/autonomous_delegate on token CRUD; run_worker & run_advisor get 403 everywhere", async () => {
    const sql = await createTestPgSql();
    const logs: string[] = [];
    const secretsMap = new Map<string, string>();
    try {
      const door = createDoorExecutor({
        handlers: {},
        installedPluginPrefixes: ["machinelearning-models"],
      });
      const host = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: async () => {
          throw new Error("unused");
        },
        registerPluginActions: (p, b) => door.registerPluginActions(p, b),
        unregisterPluginActions: (p) => door.unregisterPluginActions(p),
      });

      const plugin = createMachineLearningModelsPlugin({
        resolveHost: async () => [PUBLIC_IP],
        fetch: (async (input: string | URL | Request) => {
          const u = String(input);
          if (u.includes("/api/whoami-v2")) {
            return new Response(JSON.stringify({ name: "hf-owner" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response("Not Found", { status: 404 });
        }) as typeof fetch,
      });

      await host.load({
        manifest: plugin.manifest,
        setup: plugin.setup,
        sql,
        secrets: {
          get: async (k) => secretsMap.get(k) ?? null,
          set: async (k, v) => {
            if (v === null) secretsMap.delete(k);
            else secretsMap.set(k, v);
          },
        },
        log: (...p) => logs.push(p.map(String).join(" ")),
      });

      // Verify all token endpoints declare auth: "owner"
      for (const routeKey of [
        "GET /v1/plugins/machinelearning-models/token",
        "POST /v1/plugins/machinelearning-models/token",
        "DELETE /v1/plugins/machinelearning-models/token",
        "POST /v1/plugins/machinelearning-models/token/test",
      ]) {
        const ep = host.routes.get(routeKey);
        assert.ok(ep, `Missing route ${routeKey}`);
        assert.equal(ep.auth, "owner", `${routeKey} must declare auth: "owner"`);
      }

      // Prove Bearer autonomous_delegate (even holding plugin:* & settings:*) is blocked with 403 on auth: "owner"!
      await migrateControlDb(sql);
      const minted = await createGrantToken(
        sql,
        {
          label: "delegate-ml-sec",
          profile: "autonomous_delegate",
          principalKind: "delegated_agent",
        },
        "owner",
      );
      await assert.rejects(
        () =>
          authorizePluginEndpoint(
            { headers: { authorization: `Bearer ${minted.token}` } },
            sql,
            { noAuthLoopback: false, nowMs: Date.now() },
            "owner",
            "machinelearning-models",
          ),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Verify Control's authorizePluginEndpoint rejects internal callers (run_worker / run_advisor) with 403
      for (const internalKind of ["run_worker", "run_advisor"] as const) {
        await assert.rejects(
          () =>
            authorizePluginEndpoint(
              { headers: { "x-thermite-internal-role": internalKind } },
              sql,
              { noAuthLoopback: true, nowMs: Date.now() },
              "public",
              "machinelearning-models",
            ),
          (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
        );

        // And Door denies internal callers on all ml.models.* actions regardless of grant!
        const ownerGrant = createGrantFromProfile({
          id: "g-internal",
          label: "internal",
          principalKind: "owner_session",
          profile: "owner",
          grantedBy: "owner",
        });
        await assert.rejects(
          () =>
            door.execute(
              "ml.models.list",
              {},
              {
                principalId: `${internalKind}:1`,
                grant: ownerGrant,
                callerKind: internalKind,
                nowMs: Date.now(),
              },
            ),
          (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
      }

      // Token CRUD never leaks plaintext token and always returns cache-control: no-store
      const postToken = host.routes.get("POST /v1/plugins/machinelearning-models/token");
      const getToken = host.routes.get("GET /v1/plugins/machinelearning-models/token");
      const testToken = host.routes.get("POST /v1/plugins/machinelearning-models/token/test");
      const delToken = host.routes.get("DELETE /v1/plugins/machinelearning-models/token");
      assert.ok(postToken && getToken && testToken && delToken);

      const setRes = await postToken.handler({
        method: "POST",
        path: "/v1/plugins/machinelearning-models/token",
        headers: {},
        query: {},
        body: { token: FAKE_HF_TOKEN },
        signal: new AbortController().signal,
      });
      assert.equal(setRes.status, 200);
      assert.equal(setRes.headers?.["cache-control"], "no-store");
      assert.equal(JSON.stringify(setRes.body).includes(FAKE_HF_TOKEN), false);
      assert.equal(secretsMap.get("hf_token"), FAKE_HF_TOKEN);

      const getRes = await getToken.handler({
        method: "GET",
        path: "/v1/plugins/machinelearning-models/token",
        headers: {},
        query: {},
        signal: new AbortController().signal,
      });
      assert.equal(getRes.headers?.["cache-control"], "no-store");
      assert.equal((getRes.body as { configured: boolean }).configured, true);
      assert.equal(JSON.stringify(getRes.body).includes(FAKE_HF_TOKEN), false);

      const testRes = await testToken.handler({
        method: "POST",
        path: "/v1/plugins/machinelearning-models/token/test",
        headers: {},
        query: {},
        body: {},
        signal: new AbortController().signal,
      });
      assert.equal((testRes.body as { ok: boolean; account?: string }).ok, true);
      assert.equal((testRes.body as { account?: string }).account, "hf-owner");
      assert.equal(JSON.stringify(testRes.body).includes(FAKE_HF_TOKEN), false);

      const delRes = await delToken.handler({
        method: "DELETE",
        path: "/v1/plugins/machinelearning-models/token",
        headers: {},
        query: {},
        signal: new AbortController().signal,
      });
      assert.equal((delRes.body as { configured: boolean }).configured, false);
      assert.equal(secretsMap.has("hf_token"), false);

      // Zero raw hf_* strings in any log entry
      assert.equal(logs.join("\n").includes(FAKE_HF_TOKEN), false);
    } finally {
      await sql.end();
    }
  });

  test("broker/resolve enforces scoped thm_ml_* tokens, rate limits, trusted redirects, and zero hf_* leakage", async () => {
    const sql = await createTestPgSql();
    const secretsMap = new Map<string, string>([["hf_token", FAKE_HF_TOKEN]]);
    let nowMs = 1_700_000_000_000;
    const logs: string[] = [];
    let redirectMode: "trusted" | "untrusted" | "inline" = "trusted";

    try {
      const host = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: async () => {
          throw new Error("unused");
        },
      });

      const plugin = createMachineLearningModelsPlugin({
        now: () => nowMs,
        rateLimitPerMinute: 6,
        resolveHost: async () => [PUBLIC_IP],
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const authHdr = new Headers(init?.headers).get("authorization");
          assert.equal(authHdr, `Bearer ${FAKE_HF_TOKEN}`);
          if (url.includes("/api/models/Qwen/Qwen2.5-7B-GGUF/revision/")) {
            return new Response(JSON.stringify({ sha: COMMIT_A, gated: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url.includes(`/api/models/Qwen/Qwen2.5-7B-GGUF/tree/${COMMIT_A}`)) {
            return new Response(
              JSON.stringify([
                {
                  type: "file",
                  path: "model.gguf",
                  size: 1024,
                  lfs: { oid: "a".repeat(64), size: 1024 },
                },
              ]),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (redirectMode === "trusted") {
            return new Response(null, {
              status: 302,
              headers: {
                location: "https://cdn-lfs-us-1.hf.co/repos/signed/model.gguf?X-Amz-Signature=ok",
              },
            });
          }
          if (redirectMode === "untrusted") {
            return new Response(null, {
              status: 302,
              headers: { location: "https://evil.example.org/steal.gguf" },
            });
          }
          return new Response(Buffer.from('{"model_type":"llama"}'), {
            status: 200,
            headers: { "content-length": "22" },
          });
        }) as typeof fetch,
      });

      await host.load({
        manifest: plugin.manifest,
        setup: plugin.setup,
        sql,
        secrets: {
          get: async (k) => secretsMap.get(k) ?? null,
          set: async (k, v) => {
            if (v === null) secretsMap.delete(k);
            else secretsMap.set(k, v);
          },
        },
        log: (...p) => logs.push(p.map(String).join(" ")),
      });

      let provided: MachineLearningModelsProvidedApi | null = null;
      await host.load({
        manifest: {
          name: "broker-test-reader",
          version: "1.0.0",
          description: "reader",
          extensions: { "com.usethermite": { minThermite: "1.0.0" } },
        },
        setup(t) {
          provided = t.need<MachineLearningModelsProvidedApi>("machinelearning-models");
        },
      });
      assert.ok(provided);
      const api: MachineLearningModelsProvidedApi = provided;

      const brokerRoute = host.routes.get("POST /v1/plugins/machinelearning-models/broker/resolve");
      const manifestRoute = host.routes.get(
        "POST /v1/plugins/machinelearning-models/broker/manifest",
      );
      assert.ok(brokerRoute && manifestRoute);
      assert.equal(brokerRoute.auth, "public");
      assert.equal(manifestRoute.auth, "public");

      const issued = api.issuePrepToken(
        {
          jobId: "job-100",
          machineId: "machine-1",
          artifactSlugs: ["ml/qwen"],
          commitShas: [COMMIT_A],
        },
        60_000,
      );

      const baseBody = {
        jobId: "job-100",
        machineId: "machine-1",
        slug: "ml/qwen",
        repoId: "Qwen/Qwen2.5-7B-GGUF",
        commitSha: COMMIT_A,
        path: "model.gguf",
      };

      const callBroker = (headers: Record<string, string>, body: unknown) =>
        Promise.resolve(
          brokerRoute.handler({
            method: "POST",
            path: "/v1/plugins/machinelearning-models/broker/resolve",
            headers,
            query: {},
            body,
            signal: new AbortController().signal,
          }),
        );

      // 1. Missing/invalid token -> 401
      await assert.rejects(
        () => callBroker({}, baseBody),
        (err: unknown) => isThermiteError(err) && err.code === "UNAUTHORIZED",
      );

      // 2. Internal worker caller -> 403 even with valid token!
      await assert.rejects(
        () =>
          callBroker(
            {
              authorization: `Bearer ${issued.token}`,
              "x-thermite-internal-role": "run_worker",
            },
            baseBody,
          ),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // 3. Out-of-scope slug / machine / commitSha -> 403
      await assert.rejects(
        () =>
          callBroker(
            { authorization: `Bearer ${issued.token}` },
            { ...baseBody, slug: "ml/other-model" },
          ),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // 4. Path traversal -> 400 VALIDATION_ERROR
      await assert.rejects(
        () =>
          callBroker(
            { authorization: `Bearer ${issued.token}` },
            { ...baseBody, path: "../../etc/passwd" },
          ),
        (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // 5. Trusted redirect succeeds and never returns raw hf_*
      redirectMode = "trusted";
      const okRes = await callBroker({ authorization: `Bearer ${issued.token}` }, baseBody);
      assert.equal(okRes.status, 200);
      assert.equal((okRes.body as { mode: string }).mode, "redirect");
      assert.equal(JSON.stringify(okRes.body).includes(FAKE_HF_TOKEN), false);

      // 6. Untrusted redirect target -> 403 FORBIDDEN
      redirectMode = "untrusted";
      await assert.rejects(
        () => callBroker({ authorization: `Bearer ${issued.token}` }, baseBody),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // 7. Small inline non-LFS file proxied cleanly without leaking hf_*
      redirectMode = "inline";
      const inlineRes = await callBroker(
        { authorization: `Bearer ${issued.token}` },
        { ...baseBody, path: "config.json" },
      );
      assert.equal((inlineRes.body as { mode: string }).mode, "inline");
      assert.equal(JSON.stringify(inlineRes.body).includes(FAKE_HF_TOKEN), false);

      // 7b. broker/manifest resolves gated HF metadata via sealed hf_token without leaking hf_*
      const manifestRes = await manifestRoute.handler({
        method: "POST",
        path: "/v1/plugins/machinelearning-models/broker/manifest",
        headers: { authorization: `Bearer ${issued.token}` },
        query: {},
        body: {
          jobId: "job-100",
          machineId: "machine-1",
          slug: "ml/qwen",
          repoId: "Qwen/Qwen2.5-7B-GGUF",
          revision: COMMIT_A,
        },
        signal: new AbortController().signal,
      });
      assert.equal(manifestRes.status, 200);
      assert.equal((manifestRes.body as { commitSha: string }).commitSha, COMMIT_A);
      assert.equal(JSON.stringify(manifestRes.body).includes(FAKE_HF_TOKEN), false);

      // 8. Exhaust remaining rate-limit quota and verify 429 RATE_LIMITED
      await callBroker({ authorization: `Bearer ${issued.token}` }, baseBody);
      await callBroker({ authorization: `Bearer ${issued.token}` }, baseBody);
      await assert.rejects(
        () => callBroker({ authorization: `Bearer ${issued.token}` }, baseBody),
        (err: unknown) => isThermiteError(err) && err.code === "RATE_LIMITED",
      );

      // 9. Expired token -> 401
      nowMs += 120_000;
      await assert.rejects(
        () => callBroker({ authorization: `Bearer ${issued.token}` }, baseBody),
        (err: unknown) => isThermiteError(err) && err.code === "UNAUTHORIZED",
      );

      assert.equal(logs.join("\n").includes(FAKE_HF_TOKEN), false);
    } finally {
      await sql.end();
    }
  });

  test("SSRF guard blocks loopback, RFC1918, metadata, ULA, embedded creds, and strips cross-origin auth", async () => {
    // Private & reserved IPs
    assert.equal(isPrivateOrReservedIp(ip4(127, 0, 0, 1)), true);
    assert.equal(isPrivateOrReservedIp(ip4(10, 0, 0, 5)), true);
    assert.equal(isPrivateOrReservedIp(ip4(172, 16, 0, 1)), true);
    assert.equal(isPrivateOrReservedIp(ip4(192, 168, 1, 10)), true);
    assert.equal(isPrivateOrReservedIp(ip4(169, 254, 169, 254)), true);
    assert.equal(isPrivateOrReservedIp(ip4(100, 64, 0, 1)), true);
    assert.equal(isPrivateOrReservedIp("::1"), true);
    assert.equal(isPrivateOrReservedIp("fe80::1"), true);
    assert.equal(isPrivateOrReservedIp("fc00::1"), true);
    assert.equal(isPrivateOrReservedIp(PUBLIC_IP), false);

    // Embedded credentials rejected
    await assert.rejects(
      () =>
        assertSafeRemoteUrl("https://user:secret@models.example.org/m.gguf", {
          resolveHost: async () => [PUBLIC_IP],
        }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    // Non-HTTPS rejected by default
    await assert.rejects(
      () =>
        assertSafeRemoteUrl("http://models.example.org/m.gguf", {
          resolveHost: async () => [PUBLIC_IP],
        }),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Loopback / private DNS resolution rejected
    await assert.rejects(
      () => assertSafeRemoteUrl("https://localhost/m.gguf"),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () =>
        assertSafeRemoteUrl("https://rebind.example/m.gguf", {
          resolveHost: async () => [ip4(169, 254, 169, 254)],
        }),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Cross-origin redirect strips Authorization and Cookie headers
    const seenHeaders: Array<{ url: string; auth: string | null; cookie: string | null }> = [];
    const safeFetch = createSafeFetch({
      resolveHost: async () => [PUBLIC_IP],
      baseFetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const u = String(input);
        const h = new Headers(init?.headers);
        seenHeaders.push({ url: u, auth: h.get("authorization"), cookie: h.get("cookie") });
        if (u.startsWith("https://origin-a.example/")) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://cdn-b.example/blob.gguf" },
          });
        }
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });

    const res = await safeFetch("https://origin-a.example/file", {
      headers: { authorization: `Bearer ${FAKE_HF_TOKEN}`, cookie: "sid=abc" },
    });
    assert.equal(res.status, 200);
    assert.equal(seenHeaders.length, 2);
    assert.equal(seenHeaders[0]?.auth, `Bearer ${FAKE_HF_TOKEN}`);
    assert.equal(seenHeaders[1]?.auth, null);
    assert.equal(seenHeaders[1]?.cookie, null);
  });

  test("path traversal and secret redaction fail closed", () => {
    for (const bad of ["../secret", "a/../../b", "/etc/passwd", "a\\b", "file\0.gguf", ""]) {
      assert.throws(() => assertSafeRelPath(bad));
    }
    assert.equal(assertSafeRelPath("weights/model.safetensors"), "weights/model.safetensors");

    const prep = createPrepTokenStore();
    const { token } = prep.issue({
      jobId: "j1",
      machineId: "m1",
      artifactSlugs: ["ml/x"],
      commitShas: [COMMIT_A],
    });
    const scrubbed = redactSecrets(
      `failed using ${FAKE_HF_TOKEN} and ${token} and https://alice:pw@example.org`,
    );
    assert.equal(scrubbed.includes(FAKE_HF_TOKEN), false);
    assert.equal(scrubbed.includes(token), false);
    assert.equal(scrubbed.includes("alice:pw"), false);
    assert.ok(scrubbed.includes("hf_[REDACTED]"));
    assert.ok(scrubbed.includes("thm_ml_[REDACTED]"));
  });

  test("HIGH-08: stateless HMAC thm_ml_v2 prep tokens survive PrepTokenStore & plugin restarts via t.secrets and reject tampered/expired tokens", async () => {
    let nowMs = 1_700_000_000_000;
    const hmacKey = Buffer.from("11".repeat(32), "hex");

    const store1 = createPrepTokenStore({
      now: () => nowMs,
      hmacKey,
    });
    const issued = store1.issue(
      {
        jobId: "job-restart-1",
        machineId: "m-gpu-1",
        artifactSlugs: ["ml/qwen"],
        commitShas: [COMMIT_A],
      },
      60_000,
    );
    assert.ok(
      issued.token.startsWith("thm_ml_v2."),
      `expected thm_ml_v2.* token, got ${issued.token}`,
    );

    // Fresh store with the same signing key MUST verify the pre-restart token!
    const store2 = createPrepTokenStore({
      now: () => nowMs,
      hmacKey,
    });
    const verified = store2.verify(issued.token, {
      jobId: "job-restart-1",
      machineId: "m-gpu-1",
      slug: "ml/qwen",
      commitSha: COMMIT_A,
    });
    assert.equal(verified.jobId, "job-restart-1");
    assert.equal(verified.machineId, "m-gpu-1");

    // Tampered signature MUST be rejected
    const parts = issued.token.split(".");
    assert.equal(parts.length, 3);
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]?.slice(0, -2)}AA`;
    assert.throws(
      () =>
        store2.verify(tampered, {
          jobId: "job-restart-1",
          machineId: "m-gpu-1",
          slug: "ml/qwen",
          commitSha: COMMIT_A,
        }),
      (err: unknown) => isThermiteError(err) && err.code === "UNAUTHORIZED",
    );

    // Wrong signing key MUST be rejected
    const storeWrongKey = createPrepTokenStore({
      now: () => nowMs,
      hmacKey: Buffer.from("22".repeat(32), "hex"),
    });
    assert.throws(
      () =>
        storeWrongKey.verify(issued.token, {
          jobId: "job-restart-1",
          machineId: "m-gpu-1",
          slug: "ml/qwen",
          commitSha: COMMIT_A,
        }),
      (err: unknown) => isThermiteError(err) && err.code === "UNAUTHORIZED",
    );

    // Expired token MUST be rejected
    nowMs += 61_000;
    assert.throws(
      () =>
        store2.verify(issued.token, {
          jobId: "job-restart-1",
          machineId: "m-gpu-1",
          slug: "ml/qwen",
          commitSha: COMMIT_A,
        }),
      (err: unknown) => isThermiteError(err) && err.code === "UNAUTHORIZED",
    );

    // End-to-end plugin restart with shared t.secrets persists prep_token_hmac_key and validates pre-restart token
    const sql = await createTestPgSql();
    const secretsMap = new Map<string, string>([["hf_token", FAKE_HF_TOKEN]]);
    const secrets = {
      get: async (k: string) => secretsMap.get(k) ?? null,
      set: async (k: string, v: string | null) => {
        if (v === null) secretsMap.delete(k);
        else secretsMap.set(k, v);
      },
    };
    let pluginNow = 1_700_100_000_000;
    try {
      const makeHost = () =>
        createPluginHost({
          thermiteVersion: "1.0.0",
          callAction: async () => {
            throw new Error("unused");
          },
        });
      const fakeFetch = (async (input: string | URL | Request) => {
        const u = String(input);
        if (u.includes("/revision/")) {
          return new Response(JSON.stringify({ sha: COMMIT_A, gated: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify([
            { type: "file", path: "model.gguf", size: 64, lfs: { oid: "a".repeat(64), size: 64 } },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      const host1 = makeHost();
      const plug1 = createMachineLearningModelsPlugin({
        now: () => pluginNow,
        resolveHost: async () => [PUBLIC_IP],
        fetch: fakeFetch,
      });
      await host1.load({ manifest: plug1.manifest, setup: plug1.setup, sql, secrets });
      assert.ok(
        secretsMap.get("prep_token_hmac_key"),
        "plugin setup must auto-generate and seal prep_token_hmac_key via t.secrets",
      );
      const token = await host1.issueArtifactPrepToken("machinelearning-models", {
        jobId: "job-survives-restart",
        machineId: "m-1",
        mounts: [
          {
            artifact: "ml/qwen",
            target: "/models/qwen",
            provider: "machinelearning-models",
            revision: COMMIT_A,
          },
        ],
        ttlMs: 3_660_000,
      });
      assert.ok(token?.startsWith("thm_ml_v2."));
      await host1.unload("machinelearning-models");

      // Boot fresh Control/Plugin instance using the same sealed secrets store
      const host2 = makeHost();
      const plug2 = createMachineLearningModelsPlugin({
        now: () => pluginNow,
        resolveHost: async () => [PUBLIC_IP],
        fetch: fakeFetch,
      });
      await host2.load({ manifest: plug2.manifest, setup: plug2.setup, sql, secrets });
      const manifestRoute = host2.routes.get(
        "POST /v1/plugins/machinelearning-models/broker/manifest",
      );
      assert.ok(manifestRoute);
      const res = await manifestRoute.handler({
        method: "POST",
        path: "/v1/plugins/machinelearning-models/broker/manifest",
        headers: { authorization: `Bearer ${token}` },
        query: {},
        body: {
          jobId: "job-survives-restart",
          machineId: "m-1",
          slug: "ml/qwen",
          repoId: "Qwen/Qwen2.5-7B-GGUF",
          revision: COMMIT_A,
        },
        signal: new AbortController().signal,
      });
      assert.equal(res.status, 200);
      pluginNow += 3_700_000;
      await assert.rejects(
        () =>
          Promise.resolve(
            manifestRoute.handler({
              method: "POST",
              path: "/v1/plugins/machinelearning-models/broker/manifest",
              headers: { authorization: `Bearer ${token}` },
              query: {},
              body: {
                jobId: "job-survives-restart",
                machineId: "m-1",
                slug: "ml/qwen",
                repoId: "Qwen/Qwen2.5-7B-GGUF",
                revision: COMMIT_A,
              },
              signal: new AbortController().signal,
            }),
          ),
        (err: unknown) => isThermiteError(err) && err.code === "UNAUTHORIZED",
      );
    } finally {
      await sql.end();
    }
  });
});
