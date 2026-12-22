import assert from "node:assert/strict";
import test from "node:test";
import { THERMITE_VERSION } from "@thermite/core";
import { isThermiteError } from "@thermite/core/errors";
import { type AuthProvider, createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { createControlServer } from "../src/index.ts";
import { createMockGitPreflightCache } from "./helpers/git-preflight-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

function makeManifest(name: string) {
  return {
    name,
    version: "1.0.0",
    description: "Synthetic mock auth plugin for seam tests",
    extensions: {
      "com.usethermite": {
        minThermite: "1.0.0-alpha.0",
      },
    },
  };
}

async function reqJson(
  url: string,
  opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
) {
  const res = await fetch(url, {
    method: opts.method ?? "GET",
    headers: {
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...opts.headers,
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Record<string, unknown>,
  };
}

test("default OSS control stays single-owner with multiUserAuth: false and blocks internal callers", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({
    sql,
    port: 0,
    gitPreflightCache: createMockGitPreflightCache(),
    noAuthLoopback: false,
  });

  try {
    const initial = await reqJson(`${ctl.url}/v1/auth/status`);
    assert.equal(initial.status, 200);
    assert.equal(initial.body.hasOwner, false);
    assert.equal(initial.body.authenticated, false);
    assert.equal(initial.body.multiUserAuth, false);

    const boot = await reqJson(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      body: { username: "owner", password: "super-strong-password" },
    });
    assert.equal(boot.status, 201);
    const cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    const authed = await reqJson(`${ctl.url}/v1/auth/status`, {
      headers: { cookie },
    });
    assert.equal(authed.status, 200);
    assert.equal(authed.body.hasOwner, true);
    assert.equal(authed.body.authenticated, true);
    assert.equal(authed.body.username, "owner");
    assert.equal(authed.body.multiUserAuth, false);

    for (const role of ["run_worker", "run_advisor"] as const) {
      const blocked = await reqJson(`${ctl.url}/v1/auth/status`, {
        headers: { cookie, "x-thermite-internal-role": role },
      });
      assert.equal(blocked.status, 403);
    }
  } finally {
    await ctl.close();
  }
});

test("AuthPlugin seam: registerAuthProvider delegates session resolution, multiUserAuth, optional auth routes, and enforces internal caller denial", async () => {
  const sql = await createTestPgSql();
  const host = createPluginHost({
    thermiteVersion: THERMITE_VERSION,
    callAction: async () => {
      throw new Error("callAction not used in seam test");
    },
  });

  assert.equal(host.getAuthProvider(), null);
  assert.equal(host.hasMultiUserAuth(), false);

  let resolveCalls = 0;
  const aliceGrant = createGrantFromProfile({
    profile: "operator",
    id: "plugin-sess:alice",
    label: "Alice Session",
    principalKind: "operator_token",
    grantedBy: "mock-auth",
  });

  const mockProvider: AuthProvider = {
    id: "mock-multi-auth",
    version: "1.0.0",
    supportsMultiUser: true,
    async resolveSession(req) {
      resolveCalls++;
      const token = req.headers["x-mock-session"];
      if (token === "alice-valid") {
        return {
          principalId: "user:alice",
          grant: aliceGrant,
          nowMs: req.nowMs,
        };
      }
      if (token === "spoof-worker") {
        return {
          principalId: "user:spoof",
          grant: aliceGrant,
          callerKind: "run_worker",
          nowMs: req.nowMs,
        };
      }
      if (token === "spoof-advisor") {
        return {
          principalId: "user:spoof",
          grant: aliceGrant,
          callerKind: "run_advisor",
          nowMs: req.nowMs,
        };
      }
      return null;
    },
    async getStatusExtension(_req, auth) {
      if (auth?.principalId === "user:alice") {
        return {
          username: "alice",
          displayName: "Alice Example",
        };
      }
      return null;
    },
    async handleAuthRoute(req) {
      if (req.method === "POST" && req.path === "/v1/auth/login") {
        const body = (req.body ?? {}) as Record<string, unknown>;
        if (body.provider === "mock") {
          return {
            status: 200,
            headers: { "x-mock-auth": "handled" },
            body: { ok: true, user: "alice" },
          };
        }
      }
      return null;
    },
  };

  await host.load({
    manifest: makeManifest("mock-auth"),
    setup: (t) => {
      t.registerAuthProvider(mockProvider);
    },
  });

  assert.equal(host.getAuthProvider()?.id, "mock-multi-auth");
  assert.equal(host.hasMultiUserAuth(), true);

  // Second AuthProvider registration must conflict.
  await assert.rejects(
    () =>
      host.load({
        manifest: makeManifest("mock-auth-dup"),
        setup: (t) => {
          t.registerAuthProvider({
            id: "dup-auth",
            version: "1.0.0",
            resolveSession: () => null,
          });
        },
      }),
    (err: unknown) => isThermiteError(err) && err.code === "CONFLICT",
  );

  const ctl = await createControlServer({
    sql,
    port: 0,
    pluginHost: host,
    gitPreflightCache: createMockGitPreflightCache(),
    noAuthLoopback: false,
  });

  try {
    // Unauthenticated status reports multiUserAuth: true
    const anonStatus = await reqJson(`${ctl.url}/v1/auth/status`);
    assert.equal(anonStatus.status, 200);
    assert.equal(anonStatus.body.authenticated, false);
    assert.equal(anonStatus.body.multiUserAuth, true);

    // Plugin-resolved session works on /v1/auth/status, /v1/auth/me, CORE_ACTIONS, and /mcp
    const aliceStatus = await reqJson(`${ctl.url}/v1/auth/status`, {
      headers: { "x-mock-session": "alice-valid" },
    });
    assert.equal(aliceStatus.status, 200);
    assert.equal(aliceStatus.body.authenticated, true);
    assert.equal(aliceStatus.body.multiUserAuth, true);
    assert.equal(aliceStatus.body.principalId, "user:alice");
    assert.equal(aliceStatus.body.username, "alice");
    assert.equal(aliceStatus.body.displayName, "Alice Example");

    const aliceMe = await reqJson(`${ctl.url}/v1/auth/me`, {
      headers: { "x-mock-session": "alice-valid" },
    });
    assert.equal(aliceMe.status, 200);
    assert.equal(aliceMe.body.principalId, "user:alice");

    const aliceRuns = await reqJson(`${ctl.url}/v1/runs`, {
      headers: { "x-mock-session": "alice-valid" },
    });
    assert.equal(aliceRuns.status, 200);
    assert.ok(Array.isArray(aliceRuns.body.runs));

    const aliceMcp = await reqJson(`${ctl.url}/mcp`, {
      method: "POST",
      headers: { "x-mock-session": "alice-valid" },
      body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    });
    assert.equal(aliceMcp.status, 200);
    assert.ok(aliceMcp.body.result);

    // Optional handleAuthRoute delegates when matched and falls back when returning null
    const delegatedLogin = await reqJson(`${ctl.url}/v1/auth/login`, {
      method: "POST",
      body: { provider: "mock" },
    });
    assert.equal(delegatedLogin.status, 200);
    assert.equal(delegatedLogin.headers.get("x-mock-auth"), "handled");
    assert.equal(delegatedLogin.body.user, "alice");

    // Fallback to OSS single-owner bootstrap + login still works when handleAuthRoute returns null
    const boot = await reqJson(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      body: { username: "owner", password: "super-strong-password" },
    });
    assert.equal(boot.status, 201);
    const fallbackLogin = await reqJson(`${ctl.url}/v1/auth/login`, {
      method: "POST",
      body: { username: "owner", password: "super-strong-password" },
    });
    assert.equal(fallbackLogin.status, 200);
    assert.equal(fallbackLogin.body.username, "owner");

    // Internal callers (run_worker / run_advisor) are ALWAYS 403 FORBIDDEN even with AuthProvider
    const callsBefore = resolveCalls;
    for (const role of ["run_worker", "run_advisor"] as const) {
      const blockedRest = await reqJson(`${ctl.url}/v1/runs`, {
        headers: { "x-mock-session": "alice-valid", "x-thermite-internal-role": role },
      });
      assert.equal(blockedRest.status, 403);

      const blockedMcp = await reqJson(`${ctl.url}/mcp`, {
        method: "POST",
        headers: { "x-mock-session": "alice-valid", "x-thermite-internal-role": role },
        body: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      });
      assert.equal(blockedMcp.status, 403);
    }
    assert.equal(
      resolveCalls,
      callsBefore,
      "assertNotInternalCaller must block before AuthProvider.resolveSession is invoked",
    );

    // Even if an AuthProvider returns callerKind: run_worker or run_advisor, Door rejects with 403
    for (const token of ["spoof-worker", "spoof-advisor"] as const) {
      const spoofed = await reqJson(`${ctl.url}/v1/runs`, {
        headers: { "x-mock-session": token },
      });
      assert.equal(spoofed.status, 403);
    }

    // Unloading the auth plugin restores single-owner OSS defaults
    await host.unload("mock-auth");
    assert.equal(host.getAuthProvider(), null);
    assert.equal(host.hasMultiUserAuth(), false);

    const afterUnload = await reqJson(`${ctl.url}/v1/auth/status`, {
      headers: { "x-mock-session": "alice-valid" },
    });
    assert.equal(afterUnload.status, 200);
    assert.equal(afterUnload.body.authenticated, false);
    assert.equal(afterUnload.body.multiUserAuth, false);
  } finally {
    await ctl.close();
  }
});
