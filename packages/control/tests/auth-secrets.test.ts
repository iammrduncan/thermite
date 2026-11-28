import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isThermiteError } from "@thermite/core/errors";
import {
  authenticateRequest,
  bootstrapOwner,
  consumeJoinToken,
  createGrantToken,
  createJoinToken,
  listGrants,
  loginOwner,
  logoutOwner,
  peekJoinToken,
  revokeGrant,
} from "../src/auth/index.ts";
import { migrateControlDb } from "../src/record/index.ts";
import {
  createSecretsStore,
  loadOrCreateSecretKey,
  openSecretValue,
  sealSecretValue,
} from "../src/secrets.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "thermite-auth-sec-"));
  const sql = await createTestPgSql();
  await migrateControlDb(sql);
  return {
    dir,
    sql,
    cleanup: async () => {
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("secrets: creates secret.key with 0o600, seals AES-256-GCM with AAD, rejects tampering", async () => {
  const { dir, sql, cleanup } = await setup();
  try {
    const keyPath = join(dir, "nested", "secret.key");
    const store = await createSecretsStore(sql, keyPath);
    const st = await stat(keyPath);
    assert.equal(st.mode & 0o777, 0o600);
    assert.equal((await readFile(keyPath)).length, 32);

    // Accepts 64-hex key file as well.
    const hexPath = join(dir, "hex.key");
    await writeFile(hexPath, "a".repeat(64), { mode: 0o600 });
    assert.equal((await loadOrCreateSecretKey(hexPath)).length, 32);

    await store.set("provider", "api_key", "super-secret-value-123");
    assert.equal(await store.get("provider", "api_key"), "super-secret-value-123");

    // Zero plaintext persisted in Postgres.
    const rows = await sql<{ ciphertext: string }>`
      SELECT ciphertext FROM thermite_secrets WHERE scope = 'provider' AND key = 'api_key'`;
    assert.equal(rows.length, 1);
    const ct = rows[0]?.ciphertext ?? "";
    assert.ok(ct.startsWith("v1:"));
    assert.ok(!ct.includes("super-secret-value-123"));

    // Reload with same key decrypts cleanly.
    const store2 = await createSecretsStore(sql, keyPath);
    assert.equal(await store2.get("provider", "api_key"), "super-secret-value-123");

    // Wrong key fails cleanly.
    const wrongKey = Buffer.alloc(32, 7);
    assert.throws(() => openSecretValue(wrongKey, "provider", "api_key", ct), /decrypt/);

    // AAD mismatch (different scope or key) fails cleanly.
    const realKey = await loadOrCreateSecretKey(keyPath);
    assert.throws(() => openSecretValue(realKey, "other", "api_key", ct), /decrypt/);
    assert.throws(() => openSecretValue(realKey, "provider", "other_key", ct), /decrypt/);

    // Ciphertext tamper fails cleanly in DB read.
    const parts = ct.split(":");
    const badCt = Buffer.from(parts[3] ?? "", "base64");
    badCt[0] = (badCt[0] ?? 0) ^ 0xff;
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${badCt.toString("base64")}`;
    await sql`UPDATE thermite_secrets SET ciphertext = ${tampered} WHERE scope = 'provider' AND key = 'api_key'`;
    await assert.rejects(() => store.get("provider", "api_key"), /decrypt/);

    // Plugin scoping isolates plugins and supports null deletion.
    const alpha = store.forPlugin("alpha-plugin");
    const beta = store.forPlugin("beta-plugin");
    await alpha.set("token", "alpha-secret");
    assert.equal(await alpha.get("token"), "alpha-secret");
    assert.equal(await beta.get("token"), null);
    await alpha.set("token", null);
    assert.equal(await alpha.get("token"), null);

    // Pure round-trip with empty string value also works.
    const emptySealed = sealSecretValue(realKey, "s", "k", "");
    assert.equal(openSecretValue(realKey, "s", "k", emptySealed), "");
  } finally {
    await cleanup();
  }
});

test("auth: owner bootstrap, duplicate conflict, scrypt login cookie, session & logout", async () => {
  const { sql, cleanup } = await setup();
  try {
    const owner = await bootstrapOwner(sql, "alice", "correct-horse-battery");
    assert.equal(owner.username, "alice");

    // Duplicate bootstrap rejected with CONFLICT.
    await assert.rejects(
      () => bootstrapOwner(sql, "bob", "another-secret-pw"),
      (err) => isThermiteError(err) && err.code === "CONFLICT",
    );

    // Wrong password rejected.
    await assert.rejects(
      () => loginOwner(sql, "alice", "wrong-password"),
      (err) => isThermiteError(err) && err.code === "UNAUTHORIZED",
    );

    // Login produces HttpOnly SameSite=Lax cookie (+ Secure when requested).
    const sess = await loginOwner(sql, "alice", "correct-horse-battery", { secure: true });
    assert.ok(sess.cookie.includes("thermite_session="));
    assert.ok(sess.cookie.includes("HttpOnly"));
    assert.ok(sess.cookie.includes("SameSite=Lax"));
    assert.ok(sess.cookie.includes("Path=/"));
    assert.ok(sess.cookie.includes("Secure"));

    const authed = await authenticateRequest(
      { headers: { cookie: `thermite_session=${sess.token}` } },
      sql,
    );
    assert.equal(authed.grant?.principalKind, "owner_session");
    assert.deepEqual(authed.grant?.capabilities, ["*"]);

    // Logout immediately invalidates the session.
    await logoutOwner(sql, sess.token);
    await assert.rejects(
      () => authenticateRequest({ headers: { cookie: `thermite_session=${sess.token}` } }, sql),
      (err) => isThermiteError(err) && err.code === "UNAUTHORIZED",
    );
  } finally {
    await cleanup();
  }
});

test("auth: noAuthLoopback allows ONLY loopback and still blocks run_worker/run_advisor", async () => {
  const { sql, cleanup } = await setup();
  try {
    for (const addr of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      const a = await authenticateRequest({ headers: {}, socket: { remoteAddress: addr } }, sql, {
        noAuthLoopback: true,
      });
      assert.equal(a.grant?.principalKind, "owner_session");
      assert.deepEqual(a.grant?.capabilities, ["*"]);
    }

    for (const addr of ["192.0.2.50", "198.51.100.5", "::ffff:203.0.113.5", undefined]) {
      const a = await authenticateRequest({ headers: {}, socket: { remoteAddress: addr } }, sql, {
        noAuthLoopback: true,
      });
      assert.equal(a.grant, null);
    }

    // Internal principals hard-blocked even on loopback with noAuthLoopback.
    for (const role of ["run_worker", "run_advisor"]) {
      await assert.rejects(
        () =>
          authenticateRequest(
            {
              headers: { "x-thermite-internal-role": role },
              socket: { remoteAddress: "127.0.0.1" },
            },
            sql,
            { noAuthLoopback: true },
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN" && err.status === 403,
      );
    }
  } finally {
    await cleanup();
  }
});

test("auth: PolicyGrant token CRUD, immediate revocation, and join-token preflight vs single-use consume", async () => {
  const { sql, cleanup } = await setup();
  try {
    const now = 1_750_000_000_000;
    const { grant, token } = await createGrantToken(
      sql,
      {
        label: "ci-viewer",
        principalKind: "ci_token",
        profile: "viewer",
        capabilities: ["custom:ping"],
        expiresAt: new Date(now + 60_000).toISOString(),
      },
      "owner:alice",
    );
    assert.ok(token.startsWith("thm_tok_"));
    assert.ok(grant.capabilities.includes("runs:read"));
    assert.ok(grant.capabilities.includes("custom:ping"));
    assert.equal((await listGrants(sql)).length, 1);

    // Valid before expiry.
    const ok = await authenticateRequest({ headers: { authorization: `Bearer ${token}` } }, sql, {
      nowMs: now + 1000,
    });
    assert.equal(ok.grant?.id, grant.id);

    // Expired fails immediately.
    await assert.rejects(
      () =>
        authenticateRequest({ headers: { authorization: `Bearer ${token}` } }, sql, {
          nowMs: now + 120_000,
        }),
      (err) => isThermiteError(err) && err.code === "UNAUTHORIZED",
    );

    // Revocation takes immediate effect.
    await revokeGrant(sql, grant.id);
    assert.equal((await listGrants(sql, false)).length, 0);
    assert.equal((await listGrants(sql, true)).length, 1);
    await assert.rejects(
      () =>
        authenticateRequest({ headers: { authorization: `Bearer ${token}` } }, sql, {
          nowMs: now + 1000,
        }),
      (err) => isThermiteError(err) && err.code === "UNAUTHORIZED",
    );

    // Join token: preflight is non-destructive; consume is strictly single-use.
    const jt = await createJoinToken(sql, "gpu-node", 300, now);
    assert.ok(jt.token.startsWith("thm_join_"));
    assert.equal((await peekJoinToken(sql, jt.token, now + 1000))?.label, "gpu-node");
    assert.equal((await peekJoinToken(sql, jt.token, now + 2000))?.tokenId, jt.tokenId);
    assert.equal(await peekJoinToken(sql, jt.token, now + 400_000), null);

    // Atomic single-use consume: concurrent attempts let only ONE succeed.
    const results = await Promise.allSettled([
      consumeJoinToken(sql, jt.token, "m_first", now + 3000),
      consumeJoinToken(sql, jt.token, "m_second", now + 3000),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.filter((r) => r.status === "rejected").length, 1);
    assert.equal(await peekJoinToken(sql, jt.token, now + 4000), null);
  } finally {
    await cleanup();
  }
});
