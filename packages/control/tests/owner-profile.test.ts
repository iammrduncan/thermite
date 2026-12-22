import assert from "node:assert/strict";
import test from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import {
  bootstrapOwner,
  changeOwnerPassword,
  createControlServer,
  getFirstOwnerProfile,
  getOwnerProfile,
  hashPassword,
  migrateControlDb,
  type OwnerProfile,
  updateOwnerProfile,
} from "../src/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const VALID_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const VALID_WEBP = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
const VALID_JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgK";

async function reqJson<T = Record<string, unknown>>(
  url: string,
  method: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; headers: Headers; body: T }> {
  const res = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, headers: res.headers, body: (await res.json()) as T };
}

test("owner profile: GET/PATCH profile updates status, supports PNG/WebP/JPEG avatars, and clears fields", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({ sql, port: 0, noAuthLoopback: false });
  try {
    const boot = await reqJson<{ ownerId: string; username: string }>(
      `${ctl.url}/v1/auth/bootstrap`,
      "POST",
      { username: "alice", password: "initial-strong-password" },
    );
    assert.equal(boot.status, 201);
    const cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const authHeaders = { cookie };

    // Initial GET /v1/auth/profile
    const initial = await reqJson<{ profile: OwnerProfile }>(
      `${ctl.url}/v1/auth/profile`,
      "GET",
      undefined,
      authHeaders,
    );
    assert.equal(initial.status, 200);
    assert.equal(initial.headers.get("cache-control"), "no-store");
    assert.equal(initial.body.profile.ownerId, boot.body.ownerId);
    assert.equal(initial.body.profile.username, "alice");
    assert.equal(initial.body.profile.displayName, null);
    assert.equal(initial.body.profile.avatarUrl, null);
    assert.ok(Number.isFinite(Date.parse(initial.body.profile.createdAt)));
    assert.ok(Number.isFinite(Date.parse(initial.body.profile.updatedAt)));

    // PATCH displayName, username, and PNG avatar -> reflected immediately in status & profile
    const patchedPng = await reqJson<{ profile: OwnerProfile }>(
      `${ctl.url}/v1/auth/profile`,
      "PATCH",
      { username: "alice.dev_1", displayName: "  Alice Lovelace  ", avatarUrl: VALID_PNG },
      authHeaders,
    );
    assert.equal(patchedPng.status, 200);
    assert.equal(patchedPng.headers.get("cache-control"), "no-store");
    assert.equal(patchedPng.body.profile.username, "alice.dev_1");
    assert.equal(patchedPng.body.profile.displayName, "Alice Lovelace");
    assert.equal(patchedPng.body.profile.avatarUrl, VALID_PNG);

    const statusAfterPng = await reqJson<Record<string, unknown>>(
      `${ctl.url}/v1/auth/status`,
      "GET",
      undefined,
      authHeaders,
    );
    assert.equal(statusAfterPng.status, 200);
    assert.equal(statusAfterPng.headers.get("cache-control"), "no-store");
    assert.deepEqual(statusAfterPng.body, {
      hasOwner: true,
      authenticated: true,
      username: "alice.dev_1",
      displayName: "Alice Lovelace",
      avatarUrl: VALID_PNG,
      principalId: "owner:alice.dev_1",
      noAuthLoopback: false,
      multiUserAuth: false,
    });

    const getAfterPng = await reqJson<{ profile: OwnerProfile }>(
      `${ctl.url}/v1/auth/profile`,
      "GET",
      undefined,
      authHeaders,
    );
    assert.equal(getAfterPng.status, 200);
    assert.equal(getAfterPng.body.profile.username, "alice.dev_1");
    assert.equal(getAfterPng.body.profile.displayName, "Alice Lovelace");
    assert.equal(getAfterPng.body.profile.avatarUrl, VALID_PNG);

    // Valid WebP & JPEG avatars succeed while leaving unspecified fields untouched
    const patchedWebp = await reqJson<{ profile: OwnerProfile }>(
      `${ctl.url}/v1/auth/profile`,
      "PATCH",
      { avatarUrl: VALID_WEBP },
      authHeaders,
    );
    assert.equal(patchedWebp.status, 200);
    assert.equal(patchedWebp.body.profile.avatarUrl, VALID_WEBP);
    assert.equal(patchedWebp.body.profile.displayName, "Alice Lovelace");
    assert.equal(patchedWebp.body.profile.username, "alice.dev_1");

    const patchedJpeg = await reqJson<{ profile: OwnerProfile }>(
      `${ctl.url}/v1/auth/profile`,
      "PATCH",
      { avatarUrl: VALID_JPEG },
      authHeaders,
    );
    assert.equal(patchedJpeg.status, 200);
    assert.equal(patchedJpeg.body.profile.avatarUrl, VALID_JPEG);

    // Clearing displayName and avatarUrl with null
    const clearedNull = await reqJson<{ profile: OwnerProfile }>(
      `${ctl.url}/v1/auth/profile`,
      "PATCH",
      { displayName: null, avatarUrl: null },
      authHeaders,
    );
    assert.equal(clearedNull.status, 200);
    assert.equal(clearedNull.body.profile.displayName, null);
    assert.equal(clearedNull.body.profile.avatarUrl, null);

    const statusClearedNull = await reqJson<Record<string, unknown>>(
      `${ctl.url}/v1/auth/status`,
      "GET",
      undefined,
      authHeaders,
    );
    assert.deepEqual(statusClearedNull.body, {
      hasOwner: true,
      authenticated: true,
      username: "alice.dev_1",
      principalId: "owner:alice.dev_1",
      noAuthLoopback: false,
      multiUserAuth: false,
    });

    // Set again then clear with empty string ""
    await reqJson(
      `${ctl.url}/v1/auth/profile`,
      "PATCH",
      { displayName: "Temp Name", avatarUrl: VALID_PNG },
      authHeaders,
    );
    const clearedEmpty = await reqJson<{ profile: OwnerProfile }>(
      `${ctl.url}/v1/auth/profile`,
      "PATCH",
      { displayName: "   ", avatarUrl: "" },
      authHeaders,
    );
    assert.equal(clearedEmpty.status, 200);
    assert.equal(clearedEmpty.body.profile.displayName, null);
    assert.equal(clearedEmpty.body.profile.avatarUrl, null);
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("owner profile: rejects invalid avatars, usernames, display names, and short passwords", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({ sql, port: 0, noAuthLoopback: false });
  try {
    const boot = await reqJson(`${ctl.url}/v1/auth/bootstrap`, "POST", {
      username: "alice",
      password: "initial-strong-password",
    });
    const cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const authHeaders = { cookie };

    const oversizedAvatar = `data:image/png;base64,${"A".repeat(350_000)}`;
    const badProfilePayloads: readonly Record<string, unknown>[] = [
      { avatarUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" },
      { avatarUrl: "https://example.com/avatar.png" },
      { avatarUrl: "http://example.com/avatar.png" },
      { avatarUrl: "javascript:alert(1)" },
      {
        avatarUrl: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
      },
      { avatarUrl: oversizedAvatar },
      { username: "" },
      { username: "   " },
      { username: "alice smith" },
      { username: "alice@example.com" },
      { username: "alice\n" },
      { username: "a".repeat(65) },
      { displayName: "a".repeat(81) },
      { displayName: "Alice\x00Admin" },
      { displayName: "Alice\nAdmin" },
    ];
    for (const payload of badProfilePayloads) {
      const res = await reqJson<{ error: { code: string } }>(
        `${ctl.url}/v1/auth/profile`,
        "PATCH",
        payload,
        authHeaders,
      );
      assert.equal(
        res.status,
        400,
        `Expected 400 for payload ${JSON.stringify(payload).slice(0, 80)}`,
      );
      assert.equal(res.body.error.code, "VALIDATION_ERROR");
    }

    // Short (< 8 chars) and overlong (> 1024 chars) new passwords rejected with 400 VALIDATION_ERROR
    for (const badNewPassword of ["short", "1234567", "x".repeat(1025)]) {
      const res = await reqJson<{ error: { code: string } }>(
        `${ctl.url}/v1/auth/password`,
        "POST",
        { currentPassword: "initial-strong-password", newPassword: badNewPassword },
        authHeaders,
      );
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "VALIDATION_ERROR");
    }
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("owner profile: password change verifies current password, keeps active session, invalidates other sessions, and updates login", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({ sql, port: 0, noAuthLoopback: false });
  try {
    const boot = await reqJson(`${ctl.url}/v1/auth/bootstrap`, "POST", {
      username: "alice",
      password: "old-strong-password",
    });
    assert.equal(boot.status, 201);
    const session1 = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    // Open a second browser session for the same owner
    const login2 = await reqJson(`${ctl.url}/v1/auth/login`, "POST", {
      username: "alice",
      password: "old-strong-password",
    });
    assert.equal(login2.status, 200);
    const session2 = (login2.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.notEqual(session1, session2);

    // Wrong current password -> 401 UNAUTHORIZED
    const wrongPw = await reqJson<{ error: { code: string; message: string } }>(
      `${ctl.url}/v1/auth/password`,
      "POST",
      { currentPassword: "wrong-password", newPassword: "new-strong-password" },
      { cookie: session1 },
    );
    assert.equal(wrongPw.status, 401);
    assert.equal(wrongPw.body.error.code, "UNAUTHORIZED");
    assert.equal(wrongPw.body.error.message, "Current password is incorrect.");

    // Valid password change -> 200 { ok: true }
    const changed = await reqJson<{ ok: boolean }>(
      `${ctl.url}/v1/auth/password`,
      "POST",
      { currentPassword: "old-strong-password", newPassword: "new-strong-password" },
      { cookie: session1 },
    );
    assert.equal(changed.status, 200);
    assert.equal(changed.headers.get("cache-control"), "no-store");
    assert.deepEqual(changed.body, { ok: true });

    // Current session (session1) remains valid
    const s1Profile = await reqJson<{ profile: OwnerProfile }>(
      `${ctl.url}/v1/auth/profile`,
      "GET",
      undefined,
      { cookie: session1 },
    );
    assert.equal(s1Profile.status, 200);
    assert.equal(s1Profile.body.profile.username, "alice");

    // Second session (session2) was invalidated
    const s2Profile = await reqJson<{ error: { code: string } }>(
      `${ctl.url}/v1/auth/profile`,
      "GET",
      undefined,
      { cookie: session2 },
    );
    assert.equal(s2Profile.status, 401);
    assert.equal(s2Profile.body.error.code, "UNAUTHORIZED");

    // Login fails with old password and succeeds with new password
    const oldLogin = await reqJson(`${ctl.url}/v1/auth/login`, "POST", {
      username: "alice",
      password: "old-strong-password",
    });
    assert.equal(oldLogin.status, 401);

    const newLogin = await reqJson<{ username: string }>(`${ctl.url}/v1/auth/login`, "POST", {
      username: "alice",
      password: "new-strong-password",
    });
    assert.equal(newLogin.status, 200);
    assert.equal(newLogin.body.username, "alice");
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("owner profile: enforces owner session authz, blocks Bearer tokens, handles loopback, and redirects /profile", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({ sql, port: 0, noAuthLoopback: false });
  const loopSql = await createTestPgSql();
  const loopCtl = await createControlServer({ sql: loopSql, port: 0, noAuthLoopback: true });
  try {
    // GET /profile redirects to /#/profile (preserving query string)
    const redir = await fetch(`${ctl.url}/profile`, { redirect: "manual" });
    assert.equal(redir.status, 302);
    assert.equal(redir.headers.get("location"), "/#/profile");
    const redirQuery = await fetch(`${ctl.url}/profile?section=password`, { redirect: "manual" });
    assert.equal(redirQuery.status, 302);
    assert.equal(redirQuery.headers.get("location"), "/#/profile?section=password");

    const boot = await reqJson(`${ctl.url}/v1/auth/bootstrap`, "POST", {
      username: "alice",
      password: "initial-strong-password",
    });
    const cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const client = createThermiteClient({ baseUrl: ctl.url, headers: { cookie } });

    await reqJson(
      `${ctl.url}/v1/auth/profile`,
      "PATCH",
      { displayName: "Alice Owner", avatarUrl: VALID_PNG },
      { cookie },
    );

    // Mint both operator_token and owner_session Bearer tokens with the owner policy profile
    const ownerOpTok = await client.call("tokens.create", {
      label: "owner-op-token",
      principalKind: "operator_token",
      profile: "owner",
    });
    const ownerKindTok = await client.call("tokens.create", {
      label: "owner-kind-token",
      principalKind: "owner_session",
      profile: "owner",
    });

    // Unauthenticated requests -> 401 UNAUTHORIZED
    for (const [method, path, body] of [
      ["GET", "/v1/auth/profile", undefined],
      ["PATCH", "/v1/auth/profile", { displayName: "Anon" }],
      ["POST", "/v1/auth/password", { currentPassword: "x", newPassword: "new-password-123" }],
    ] as const) {
      const res = await reqJson<{ error: { code: string } }>(`${ctl.url}${path}`, method, body);
      assert.equal(res.status, 401, `Expected 401 for unauthenticated ${method} ${path}`);
      assert.equal(res.body.error.code, "UNAUTHORIZED");
    }

    // Owner-profile Bearer tokens -> 403 FORBIDDEN ("Owner session required.")
    for (const tok of [ownerOpTok.token, ownerKindTok.token]) {
      const bearerHeaders = { authorization: `Bearer ${tok}` };
      for (const [method, path, body] of [
        ["GET", "/v1/auth/profile", undefined],
        ["PATCH", "/v1/auth/profile", { displayName: "Hijacked" }],
        [
          "POST",
          "/v1/auth/password",
          { currentPassword: "initial-strong-password", newPassword: "hijacked-password" },
        ],
      ] as const) {
        const res = await reqJson<{ error: { code: string; message: string } }>(
          `${ctl.url}${path}`,
          method,
          body,
          bearerHeaders,
        );
        assert.equal(res.status, 403, `Expected 403 for Bearer token on ${method} ${path}`);
        assert.equal(res.body.error.code, "FORBIDDEN");
        assert.equal(res.body.error.message, "Owner session required.");
      }

      // Status for Bearer token must not include owner username/displayName/avatarUrl
      const st = await reqJson<Record<string, unknown>>(
        `${ctl.url}/v1/auth/status`,
        "GET",
        undefined,
        bearerHeaders,
      );
      assert.equal(st.status, 200);
      assert.equal(st.body.username, undefined);
      assert.equal(st.body.displayName, undefined);
      assert.equal(st.body.avatarUrl, undefined);
    }

    // Loopback mode before any owner exists -> 404 NOT_FOUND ("No owner account configured.")
    const noOwnerRes = await reqJson<{ error: { code: string; message: string } }>(
      `${loopCtl.url}/v1/auth/profile`,
      "GET",
    );
    assert.equal(noOwnerRes.status, 404);
    assert.equal(noOwnerRes.body.error.code, "NOT_FOUND");
    assert.equal(noOwnerRes.body.error.message, "No owner account configured.");

    // Once an owner exists in loopback mode, status and profile resolve via getFirstOwnerProfile
    await bootstrapOwner(loopSql, "local-owner", "loopback-password-1");
    const loopPatch = await reqJson<{ profile: OwnerProfile }>(
      `${loopCtl.url}/v1/auth/profile`,
      "PATCH",
      { displayName: "Local Owner", avatarUrl: VALID_WEBP },
    );
    assert.equal(loopPatch.status, 200);
    assert.equal(loopPatch.body.profile.username, "local-owner");
    assert.equal(loopPatch.body.profile.displayName, "Local Owner");

    const loopStatus = await reqJson<Record<string, unknown>>(
      `${loopCtl.url}/v1/auth/status`,
      "GET",
    );
    assert.equal(loopStatus.status, 200);
    assert.deepEqual(loopStatus.body, {
      hasOwner: true,
      authenticated: true,
      username: "local-owner",
      displayName: "Local Owner",
      avatarUrl: VALID_WEBP,
      principalId: "owner:loopback",
      noAuthLoopback: true,
      multiUserAuth: false,
    });
  } finally {
    await ctl.close();
    await loopCtl.close();
    await sql.end();
    await loopSql.end();
  }
});

test("auth helpers: username conflict, missing owner NOT_FOUND, and getFirstOwnerProfile ordering", async () => {
  const sql = await createTestPgSql();
  await migrateControlDb(sql);
  try {
    assert.equal(await getOwnerProfile(sql, "own_missing"), null);
    assert.equal(await getFirstOwnerProfile(sql), null);

    await assert.rejects(
      () => updateOwnerProfile(sql, "own_missing", { displayName: "Ghost" }),
      (err) => isThermiteError(err) && err.code === "NOT_FOUND",
    );
    await assert.rejects(
      () => changeOwnerPassword(sql, "own_missing", "old-pass", "new-strong-password"),
      (err) => isThermiteError(err) && err.code === "NOT_FOUND",
    );

    const first = await bootstrapOwner(sql, "first-owner", "first-password-1");
    const secondHash = await hashPassword("second-password-1");
    await sql`
      INSERT INTO thermite_owners (id, username, password_hash, created_at)
      VALUES ('own_second', 'second-owner', ${secondHash}, NOW() + INTERVAL '1 second')
    `;

    const firstProfile = await getFirstOwnerProfile(sql);
    assert.equal(firstProfile?.ownerId, first.ownerId);

    // Renaming first-owner to second-owner's username throws CONFLICT
    await assert.rejects(
      () => updateOwnerProfile(sql, first.ownerId, { username: "second-owner" }),
      (err) => isThermiteError(err) && err.code === "CONFLICT",
    );
  } finally {
    await sql.end();
  }
});
