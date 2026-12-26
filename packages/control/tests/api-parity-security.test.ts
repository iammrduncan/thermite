import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createUser } from "@nats-io/nkeys";
import { CORE_ACTIONS } from "@thermite/core/api";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import WebSocket from "ws";
import {
  createControlServer,
  REST_AD_HOC_ALLOWLIST,
  REST_NON_ACTION_ALLOWLIST,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createMockGitPreflightCache } from "./helpers/git-preflight-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const SAMPLE_YAML = [
  "name: parity-test",
  "mode: hill_climb",
  "repo: https://example.test/parity.git",
  "device: cpu",
  "editable_paths: [kernel.c]",
  'build: "echo ok"',
  'run: "echo 1.0"',
  "score:",
  "  metric: gflops",
  "  direction: max",
].join("\n");

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Record<string, unknown>,
  };
}

async function mcpRpc(
  url: string,
  method: string,
  params: unknown,
  headers: Record<string, string>,
) {
  return postJson(`${url}/mcp`, { jsonrpc: "2.0", id: 1, method, params }, headers);
}

async function openWsStatus(
  wsUrl: string,
  headers?: Record<string, string>,
): Promise<{ ok: true; reply: string } | { ok: false; statusCode: number }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers });
    ws.once("open", () => ws.send("ping"));
    ws.once("message", (d) => {
      ws.close();
      resolve({ ok: true, reply: String(d) });
    });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve({ ok: false, statusCode: res.statusCode ?? 0 });
    });
    ws.once("error", (err) => {
      // unexpected-response fires before error on HTTP rejection; only reject real transport errors.
      if (!/Unexpected server response/i.test(err.message)) reject(err);
    });
  });
}

test("promoted CORE_ACTIONS parity: REST + ThermiteClient + MCP + 202/cache-control + machines.enroll + thermite_audit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-parity-"));
  const dataDir = join(dir, "data");
  const reqDir = join(dir, "requests");
  await mkdir(dataDir, { recursive: true });
  await mkdir(reqDir, { recursive: true });
  await writeFile(
    join(dataDir, "local-host.json"),
    JSON.stringify({
      hostname: "lab-host-1",
      platform: "linux",
      arch: "x64",
      wallMode: "host",
      devices: [{ id: "cpu-0", kind: "cpu", name: "Host CPU", cpuCores: 8 }],
    }),
    "utf8",
  );

  const sql = await createTestPgSql();
  const busCaPem = "-----BEGIN CERTIFICATE-----\nPARITY-TEST-CA\n-----END CERTIFICATE-----\n";
  const ctl = await createControlServer({
    sql,
    port: 0,
    gitPreflightCache: createMockGitPreflightCache(),
    noAuthLoopback: false,
    busCaPem,
    dataDir,
    controlRequestsDir: reqDir,
    getBootstrapLog: async (runId) => ({ entries: [{ stage: "plan", runId }] }),
  });

  try {
    const boot = await postJson(`${ctl.url}/v1/auth/bootstrap`, {
      username: "owner",
      password: "super-strong-password",
    });
    assert.equal(boot.status, 201);
    const ownerCookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { cookie: ownerCookie },
    });

    const viewerTok = await ownerClient.call("tokens.create", {
      label: "viewer-parity",
      principalKind: "operator_token",
      profile: "viewer",
    });
    const opTok = await ownerClient.call("tokens.create", {
      label: "op-parity",
      principalKind: "operator_token",
      profile: "operator",
    });
    const delTok = await ownerClient.call("tokens.create", {
      label: "delegate-parity",
      principalKind: "delegated_agent",
      profile: "autonomous_delegate",
    });
    const ownerTok = await ownerClient.call("tokens.create", {
      label: "owner-bearer-parity",
      principalKind: "operator_token",
      profile: "owner",
    });

    // 1. Seed campaign, run, attempt, and enrolled machine via ThermiteClient (including machines.enroll!)
    const cmp = await ownerClient.call("campaigns.create", {
      name: "parity-cmp",
      yaml: SAMPLE_YAML,
    });
    const run = await ownerClient.call("runs.start", { campaignId: cmp.campaignId });
    await ctl.record.dispatch({
      type: "attempt.submitted",
      runId: run.runId,
      attemptId: "att-parity-1",
      laneId: "lane-1",
      commitRef: "abc1234",
      summary: "initial attempt",
    });

    const joinTok = await ownerClient.call("machines.token_create", {
      label: "runner-parity",
      ttlSeconds: 300,
    });
    const runnerPubKey = createUser().getPublicKey();
    const unauthClient = createThermiteClient({ baseUrl: ctl.url });
    const enrolled = await unauthClient.call("machines.enroll", {
      token: joinTok.token,
      publicKey: runnerPubKey,
      name: "runner-parity",
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU 0" }],
    });
    assert.ok(enrolled.machineId);
    assert.equal(enrolled.status, "online");
    assert.equal(enrolled.wsFallbackUrl, ctl.wsFallbackUrl);
    assert.equal(enrolled.busCaPem, busCaPem);

    // 2. All 10 promoted CORE_ACTIONS work via ThermiteClient & REST with expected status/headers
    const camps = await ownerClient.call("campaigns.list", {});
    assert.ok(camps.campaigns.some((c) => c.campaignId === cmp.campaignId));

    const events = await ownerClient.call("events.list", {
      runId: run.runId,
      sinceSeq: 0,
      limit: 999,
    });
    assert.ok(events.events.length >= 1);

    const diff = await ownerClient.call("attempts.diff", {
      runId: run.runId,
      attemptId: "att-parity-1",
    });
    assert.equal(diff.attemptId, "att-parity-1");
    assert.equal(diff.commitRef, "abc1234");

    const dirAdd = await ownerClient.call("runs.directives_mutate", {
      runId: run.runId,
      action: "add",
      kind: "focus",
      instruction: "Vectorize inner matmul loop",
    });
    assert.equal(dirAdd.directives.length, 1);
    const addedId = dirAdd.directives[0]?.id ?? "";
    assert.ok(addedId);
    const dirRem = await ownerClient.call("runs.directives_mutate", {
      runId: run.runId,
      action: "remove",
      directiveId: addedId,
    });
    assert.equal(dirRem.directives.length, 0);

    const bootLogRes = await fetch(`${ctl.url}/v1/runs/${run.runId}/bootstrap/log`, {
      headers: { authorization: `Bearer ${viewerTok.token}` },
    });
    assert.equal(bootLogRes.status, 200);
    assert.equal(bootLogRes.headers.get("cache-control"), "no-store");
    const bootLog = (await bootLogRes.json()) as {
      runId: string;
      entries: Array<{ stage: string }>;
    };
    assert.equal(bootLog.runId, run.runId);
    assert.equal(bootLog.entries[0]?.stage, "plan");

    const catalog = await ownerClient.call("providers.catalog", {});
    assert.ok(catalog.providers.length > 0);

    const sample = await ownerClient.call("samples.matmul_cpu", {});
    assert.equal(sample.name, "matmul-cpu");
    assert.match(sample.yaml, /matmul/i);

    const lhGetRes = await fetch(`${ctl.url}/v1/machines/local-host`, {
      headers: { authorization: `Bearer ${viewerTok.token}` },
    });
    assert.equal(lhGetRes.status, 200);
    assert.equal(lhGetRes.headers.get("cache-control"), "no-store");
    const lhViewer = (await lhGetRes.json()) as { available: boolean; canConfigure: boolean };
    assert.equal(lhViewer.available, true);
    assert.equal(lhViewer.canConfigure, false, "viewer lacks compute:manage");

    const lhOwner = await ownerClient.call("machines.local_host_get", {});
    assert.equal(lhOwner.available, true);
    assert.equal(lhOwner.canConfigure, true);

    const revRes = await postJson(
      `${ctl.url}/v1/machines/${enrolled.machineId}/reverify`,
      {},
      { authorization: `Bearer ${ownerTok.token}` },
    );
    assert.equal(revRes.status, 202);
    assert.equal(revRes.headers.get("cache-control"), "no-store");
    assert.deepEqual(revRes.body, { queued: true, machineId: enrolled.machineId });

    const lhCfgRes = await postJson(
      `${ctl.url}/v1/machines/local-host/configure`,
      { devices: ["cpu-0"], wall: "host" },
      { authorization: `Bearer ${ownerTok.token}` },
    );
    assert.equal(lhCfgRes.status, 202);
    assert.equal(lhCfgRes.headers.get("cache-control"), "no-store");
    assert.equal(lhCfgRes.body.queued, true);

    // 3. MCP tools/list & tools/call parity across profiles
    const listMcp = async (token: string) => {
      const r = await mcpRpc(ctl.url, "tools/list", {}, { authorization: `Bearer ${token}` });
      assert.equal(r.status, 200);
      const result = r.body.result as { tools: Array<{ name: string }> };
      return new Set(result.tools.map((t) => t.name));
    };
    const viewerTools = await listMcp(viewerTok.token);
    const opTools = await listMcp(opTok.token);
    const delTools = await listMcp(delTok.token);
    const ownerTools = await listMcp(ownerTok.token);

    assert.equal(ownerTools.size, CORE_ACTIONS.length);
    for (const roTool of [
      "campaigns_list",
      "campaigns_inspect_repo",
      "events_list",
      "attempts_diff",
      "attempts_logs",
      "logs_query",
      "logs_facets",
      "logs_context",
      "llm_requests_list",
      "llm_requests_get",
      "runs_bootstrap_log",
      "providers_catalog",
      "machines_local_host_get",
      "samples_matmul_cpu",
    ]) {
      assert.ok(viewerTools.has(roTool), `viewer MCP missing ${roTool}`);
    }
    assert.equal(viewerTools.has("runs_directives_mutate"), false);
    assert.equal(viewerTools.has("machines_reverify"), false);
    assert.equal(viewerTools.has("machines_local_host_configure"), false);
    assert.ok(opTools.has("runs_directives_mutate"));
    assert.ok(opTools.has("machines_reverify"));
    assert.ok(opTools.has("machines_local_host_configure"));
    assert.ok(delTools.has("machines_reverify"));
    assert.ok(delTools.has("machines_local_host_configure"));
    assert.ok(ownerTools.has("machines_reverify"));
    assert.ok(ownerTools.has("machines_local_host_configure"));

    const mcpCall = await mcpRpc(
      ctl.url,
      "tools/call",
      { name: "campaigns_list", arguments: {} },
      { authorization: `Bearer ${viewerTok.token}` },
    );
    assert.equal(mcpCall.status, 200);
    assert.ok(mcpCall.body.result);

    // 4. thermite_audit records emitted for promoted actions
    const auditRows = await sql<{ action: string }>`SELECT action FROM thermite_audit`;
    const audited = new Set(auditRows.map((r) => r.action));
    for (const act of [
      "campaigns.list",
      "events.list",
      "attempts.diff",
      "runs.directives_mutate",
      "runs.bootstrap_log",
      "providers.catalog",
      "samples.matmul_cpu",
      "machines.local_host_get",
      "machines.local_host_configure",
      "machines.reverify",
      "machines.enroll",
    ]) {
      assert.ok(audited.has(act), `Expected thermite_audit row for ${act}`);
    }
  } finally {
    await ctl.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("secret-handling provider routes enforce isOwnerSessionAuth + thermite_audit and block internal callers everywhere", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-prov-sec-"));
  const sql = await createTestPgSql();
  const ctl = await createControlServer({
    sql,
    port: 0,
    gitPreflightCache: createMockGitPreflightCache(),
    noAuthLoopback: false,
    secretKeyPath: join(dir, "secret.key"),
    testProvider: async () => ({ ok: true, latencyMs: 5, models: [] }),
  });

  try {
    const boot = await postJson(`${ctl.url}/v1/auth/bootstrap`, {
      username: "owner",
      password: "super-strong-password",
    });
    assert.equal(boot.status, 201);
    const ownerCookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { cookie: ownerCookie },
    });

    const delTok = await ownerClient.call("tokens.create", {
      label: "delegate-sec",
      principalKind: "delegated_agent",
      profile: "autonomous_delegate",
    });
    const ownerBearer = await ownerClient.call("tokens.create", {
      label: "owner-bearer-sec",
      principalKind: "operator_token",
      profile: "owner",
    });

    // Internal caller blocked unconditionally even on GET /v1/health
    const internalHealth = await fetch(`${ctl.url}/v1/health`, {
      headers: { "x-thermite-internal-role": "run_worker" },
    });
    assert.equal(internalHealth.status, 403);

    // Owner session creates a provider first
    const created = await postJson(
      `${ctl.url}/v1/providers`,
      { kind: "ollama", name: "Local Ollama", baseUrl: "http://127.0.0.1:11434/v1" },
      { cookie: ownerCookie },
    );
    assert.equal(created.status, 200);
    const providerId = (created.body.provider as { id: string }).id;

    // Both autonomous_delegate (has settings:*) and owner-profile Bearer tokens are denied 403!
    for (const token of [delTok.token, ownerBearer.token]) {
      const auth = { authorization: `Bearer ${token}` };
      assert.equal(
        (await postJson(`${ctl.url}/v1/providers`, { kind: "ollama", name: "Rogue" }, auth)).status,
        403,
      );
      assert.equal(
        (await postJson(`${ctl.url}/v1/providers/test`, { kind: "ollama" }, auth)).status,
        403,
      );
      assert.equal(
        (
          await fetch(`${ctl.url}/v1/providers/${providerId}/endpoint`, {
            method: "PATCH",
            headers: { "content-type": "application/json", ...auth },
            body: JSON.stringify({ baseUrl: "http://127.0.0.1:11434/v1" }),
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await fetch(`${ctl.url}/v1/providers/${providerId}/credentials`, {
            method: "PATCH",
            headers: { "content-type": "application/json", ...auth },
            body: JSON.stringify({ apiKey: "example-key-rejected" }),
          })
        ).status,
        403,
      );
      assert.equal(
        (await fetch(`${ctl.url}/v1/providers/${providerId}`, { method: "DELETE", headers: auth }))
          .status,
        403,
      );
      assert.equal(
        (await postJson(`${ctl.url}/v1/providers/signin/start`, { kind: "openai-chatgpt" }, auth))
          .status,
        403,
      );
      assert.equal(
        (await fetch(`${ctl.url}/v1/providers/signin/nonexistent`, { headers: auth })).status,
        403,
      );
      assert.equal(
        (await postJson(`${ctl.url}/v1/providers/signin/nonexistent/finish`, { code: "abc" }, auth))
          .status,
        403,
      );
      assert.equal(
        (
          await fetch(`${ctl.url}/v1/providers/signin/nonexistent`, {
            method: "DELETE",
            headers: auth,
          })
        ).status,
        403,
      );
    }

    // Owner session succeeds on test, endpoint update, delete, profile update, password change
    assert.equal(
      (await postJson(`${ctl.url}/v1/providers/test`, { kind: "ollama" }, { cookie: ownerCookie }))
        .status,
      200,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/providers/${providerId}/endpoint`, {
          method: "PATCH",
          headers: { "content-type": "application/json", cookie: ownerCookie },
          body: JSON.stringify({ baseUrl: "http://127.0.0.1:11435/v1" }),
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/providers/${providerId}/credentials`, {
          method: "PATCH",
          headers: { "content-type": "application/json", cookie: ownerCookie },
          body: JSON.stringify({ apiKey: "example-key-audited" }),
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/providers/${providerId}`, {
          method: "DELETE",
          headers: { cookie: ownerCookie },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/auth/profile`, {
          method: "PATCH",
          headers: { "content-type": "application/json", cookie: ownerCookie },
          body: JSON.stringify({ displayName: "Audited Owner" }),
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await postJson(
          `${ctl.url}/v1/auth/password`,
          { currentPassword: "super-strong-password", newPassword: "even-stronger-password" },
          { cookie: ownerCookie },
        )
      ).status,
      200,
    );

    const auditRows = await sql<{ action: string }>`SELECT action FROM thermite_audit`;
    const audited = new Set(auditRows.map((r) => r.action));
    for (const act of [
      "providers.connect",
      "providers.test",
      "providers.endpoint_update",
      "providers.credentials_update",
      "providers.remove",
      "auth.profile_update",
      "auth.password_change",
    ]) {
      assert.ok(audited.has(act), `Expected thermite_audit row for ad-hoc mutation ${act}`);
    }
  } finally {
    await ctl.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("plugin routes & WebSockets enforce default-deny, auth modes, and cross-origin WS Origin guard", async () => {
  const sql = await createTestPgSql();
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });

  await pluginHost.load({
    manifest: {
      name: "sec-plug",
      version: "1.0.0",
      description: "Plugin auth security test",
      license: "Apache-2.0",
      extensions: { "com.usethermite": { minThermite: "1.0.0" } },
    },
    setup(t) {
      t.route("GET", "/unannotated", () => ({ status: 200, body: { ok: true } }));
      t.route("GET", "/pub", () => ({ status: 200, body: { ok: "pub" } }), { auth: "public" });
      t.route("GET", "/authed", () => ({ status: 200, body: { ok: "authed" } }), {
        auth: "authenticated",
      });
      t.route("GET", "/owner", () => ({ status: 200, body: { ok: "owner" } }), { auth: "owner" });
      t.route("GET", "/cap", () => ({ status: 200, body: { ok: "cap" } }), {
        auth: { capability: "sec-plug:read" },
      });

      const echo = (ws: {
        onMessage(cb: (d: string | Uint8Array) => void): void;
        send(d: string): void;
      }) => {
        ws.onMessage((d) => ws.send(`ok:${String(d)}`));
      };
      t.socket("/ws-unannotated", echo);
      t.socket("/ws-pub", echo, { auth: "public" });
      t.socket("/ws-authed", echo, { auth: "authenticated" });
      t.socket("/ws-owner", echo, { auth: "owner" });
      t.socket("/ws-cap", echo, { auth: { capability: "sec-plug:stream" } });
    },
  });

  const ctl = await createControlServer({ sql, pluginHost, port: 0, noAuthLoopback: false });
  const wsBase = ctl.url.replace("http", "ws");

  try {
    const boot = await postJson(`${ctl.url}/v1/auth/bootstrap`, {
      username: "owner",
      password: "super-strong-password",
    });
    const ownerCookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { cookie: ownerCookie },
    });

    const viewerTok = await ownerClient.call("tokens.create", {
      label: "viewer-ws",
      principalKind: "operator_token",
      profile: "viewer",
    });
    const delTok = await ownerClient.call("tokens.create", {
      label: "delegate-ws",
      principalKind: "delegated_agent",
      profile: "autonomous_delegate",
    });
    const ownerBearer = await ownerClient.call("tokens.create", {
      label: "owner-bearer-ws",
      principalKind: "operator_token",
      profile: "owner",
    });

    // HTTP route default-deny & auth modes
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/plugins/sec-plug/unannotated`, {
          headers: { cookie: ownerCookie },
        })
      ).status,
      403,
      "unannotated plugin route MUST fail closed even for owner",
    );
    assert.equal((await fetch(`${ctl.url}/v1/plugins/sec-plug/pub`)).status, 200);
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/plugins/sec-plug/pub`, {
          headers: { "x-thermite-internal-role": "run_advisor" },
        })
      ).status,
      403,
    );
    assert.equal((await fetch(`${ctl.url}/v1/plugins/sec-plug/authed`)).status, 401);
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/plugins/sec-plug/authed`, {
          headers: { authorization: `Bearer ${viewerTok.token}` },
        })
      ).status,
      200,
    );
    assert.equal((await fetch(`${ctl.url}/v1/plugins/sec-plug/owner`)).status, 401);
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/plugins/sec-plug/owner`, {
          headers: { authorization: `Bearer ${ownerBearer.token}` },
        })
      ).status,
      403,
    );
    assert.equal(
      (await fetch(`${ctl.url}/v1/plugins/sec-plug/owner`, { headers: { cookie: ownerCookie } }))
        .status,
      200,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/plugins/sec-plug/cap`, {
          headers: { authorization: `Bearer ${viewerTok.token}` },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/plugins/sec-plug/cap`, {
          headers: { authorization: `Bearer ${delTok.token}` },
        })
      ).status,
      200,
    );

    // WebSocket default-deny, auth modes, and Origin guard
    assert.deepEqual(
      await openWsStatus(`${wsBase}/v1/plugins/sec-plug/ws-unannotated`, { cookie: ownerCookie }),
      { ok: false, statusCode: 403 },
    );
    assert.deepEqual(await openWsStatus(`${wsBase}/v1/plugins/sec-plug/ws-pub`), {
      ok: true,
      reply: "ok:ping",
    });
    assert.deepEqual(await openWsStatus(`${wsBase}/v1/plugins/sec-plug/ws-authed`), {
      ok: false,
      statusCode: 401,
    });
    assert.deepEqual(
      await openWsStatus(`${wsBase}/v1/plugins/sec-plug/ws-authed`, {
        authorization: `Bearer ${viewerTok.token}`,
      }),
      { ok: true, reply: "ok:ping" },
    );
    assert.deepEqual(
      await openWsStatus(`${wsBase}/v1/plugins/sec-plug/ws-owner`, {
        authorization: `Bearer ${ownerBearer.token}`,
      }),
      { ok: false, statusCode: 403 },
    );
    assert.deepEqual(
      await openWsStatus(`${wsBase}/v1/plugins/sec-plug/ws-owner`, {
        cookie: ownerCookie,
        origin: ctl.url,
      }),
      { ok: true, reply: "ok:ping" },
    );
    // Cross-origin and null Origin MUST be rejected (CSWSH defense)
    assert.deepEqual(
      await openWsStatus(`${wsBase}/v1/plugins/sec-plug/ws-owner`, {
        cookie: ownerCookie,
        origin: "https://evil.example",
      }),
      { ok: false, statusCode: 403 },
    );
    assert.deepEqual(
      await openWsStatus(`${wsBase}/v1/plugins/sec-plug/ws-authed`, {
        cookie: ownerCookie,
        origin: "null",
      }),
      { ok: false, statusCode: 403 },
    );
    // Capability-gated WS rejects viewer and allows delegate (`plugin:*`)
    assert.deepEqual(
      await openWsStatus(`${wsBase}/v1/plugins/sec-plug/ws-cap`, {
        authorization: `Bearer ${viewerTok.token}`,
      }),
      { ok: false, statusCode: 403 },
    );
    assert.deepEqual(
      await openWsStatus(`${wsBase}/v1/plugins/sec-plug/ws-cap`, {
        authorization: `Bearer ${delTok.token}`,
      }),
      { ok: true, reply: "ok:ping" },
    );
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("REST_NON_ACTION_ALLOWLIST is unique, exported, and strictly disjoint from CORE_ACTIONS", () => {
  assert.equal(REST_AD_HOC_ALLOWLIST, REST_NON_ACTION_ALLOWLIST);
  assert.ok(REST_NON_ACTION_ALLOWLIST.length >= 31);

  const coreRoutes = new Set(CORE_ACTIONS.map((a) => `${a.http.method} ${a.http.path}`));
  const seen = new Set<string>();
  for (const entry of REST_NON_ACTION_ALLOWLIST) {
    const key = `${entry.method} ${entry.path}`;
    assert.equal(seen.has(key), false, `Duplicate allowlist entry: ${key}`);
    seen.add(key);
    assert.equal(
      coreRoutes.has(key),
      false,
      `Allowlist must not shadow CORE_ACTIONS route: ${key}`,
    );
    assert.ok(entry.reason.length > 5);
  }
  for (const required of [
    "GET /docs/screenshots/:name",
    "GET /v1/logs/live",
    "GET /v1/git/credentials",
    "POST /v1/git/credentials",
    "PATCH /v1/git/credentials/:credentialId",
    "DELETE /v1/git/credentials/:credentialId",
    "POST /v1/git/credentials/test",
  ]) {
    assert.ok(seen.has(required), `Missing expected REST_NON_ACTION_ALLOWLIST route: ${required}`);
  }
});

test("CRIT-02: needs.resolve rejects cross-run PolicyGrant bypass and needs.list filters by grant scope", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({ sql, port: 0, noAuthLoopback: false });
  try {
    const ownerGrant = createGrantFromProfile({
      id: "g-owner-needs",
      label: "owner",
      profile: "owner",
      principalKind: "owner_session",
      grantedBy: "test",
    });
    const ownerAuth = { principalId: "owner-1", grant: ownerGrant, nowMs: Date.now() };
    await ctl.record.dispatch({
      type: "run.created",
      runId: "run-A",
      campaignId: "camp-A",
      mode: "hill_climb",
      config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
    });
    await ctl.record.dispatch({
      type: "run.created",
      runId: "run-B",
      campaignId: "camp-B",
      mode: "hill_climb",
      config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
    });
    await ctl.record.dispatch({
      type: "need.opened",
      needId: "need-A",
      runId: "run-A",
      kind: "custom",
      scope: {},
      summary: "Need on run-A",
    });
    await ctl.record.dispatch({
      type: "need.opened",
      needId: "need-B",
      runId: "run-B",
      kind: "custom",
      scope: {},
      summary: "Need on run-B",
    });

    const runAScopedGrant = createGrantFromProfile({
      id: "g-run-a-only",
      label: "run-a-only",
      profile: "autonomous_delegate",
      principalKind: "delegated_agent",
      grantedBy: "test",
      scope: { runIds: ["run-A"] },
    });
    const runAAuth = { principalId: "agent-a", grant: runAScopedGrant, nowMs: Date.now() };

    // Forged runId: attacker passes run-A in body to bypass Door scope check on need-B (owned by run-B).
    await assert.rejects(
      () =>
        ctl.door.execute(
          "needs.resolve",
          { needId: "need-B", runId: "run-A", resolution: "approve" },
          runAAuth,
        ),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      "must reject forged runId when need belongs to a different run",
    );
    assert.equal(
      ctl.record.getState().needs["need-B"]?.status,
      "open",
      "need-B must remain open after rejected cross-run attempt",
    );

    // needs.list scoped to run-A (with AND without explicit runId) must not leak need-B.
    const listedA = await ctl.door.execute("needs.list", { runId: "run-A" }, runAAuth);
    assert.deepEqual(
      listedA.needs.map((n) => n.needId),
      ["need-A"],
    );
    const listedAUnfiltered = await ctl.door.execute("needs.list", {}, runAAuth);
    assert.deepEqual(
      listedAUnfiltered.needs.map((n) => n.needId),
      ["need-A"],
    );

    // Omitting runId on needs.resolve still enforces persisted need's runId (rejects need-B!).
    await assert.rejects(
      () =>
        ctl.door.execute("needs.resolve", { needId: "need-B", resolution: "approve" }, runAAuth),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Campaign-scoped grant sees & resolves camp-A needs, rejects camp-B needs.
    const campAGrant = createGrantFromProfile({
      id: "g-camp-a-only",
      label: "camp-a-only",
      profile: "autonomous_delegate",
      principalKind: "delegated_agent",
      grantedBy: "test",
      scope: { campaignIds: ["camp-A"] },
    });
    const campAAuth = { principalId: "agent-camp-a", grant: campAGrant, nowMs: Date.now() };
    const listedCampA = await ctl.door.execute("needs.list", {}, campAAuth);
    assert.deepEqual(
      listedCampA.needs.map((n) => n.needId),
      ["need-A"],
    );
    await assert.rejects(
      () =>
        ctl.door.execute("needs.resolve", { needId: "need-B", resolution: "approve" }, campAAuth),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Legitimate in-scope resolution on run-A (with omitted runId) succeeds.
    const resolvedA = await ctl.door.execute(
      "needs.resolve",
      { needId: "need-A", resolution: "approve" },
      campAAuth,
    );
    assert.equal(resolvedA.needId, "need-A");
    assert.equal(ctl.record.getState().needs["need-A"]?.status, "resolved");

    // Owner can still resolve need-B cleanly.
    const resolvedB = await ctl.door.execute(
      "needs.resolve",
      { needId: "need-B", resolution: "approve" },
      ownerAuth,
    );
    assert.equal(resolvedB.needId, "need-B");
    assert.equal(ctl.record.getState().needs["need-B"]?.status, "resolved");
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("HIGH-10: machines.undrain REST/MCP/Door parity, compute:manage policy, degraded preservation, and 409 on retired", async () => {
  let nowMs = 1_760_000_000_000;
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const ctl = await createControlServer({
    sql,
    bus,
    port: 0,
    noAuthLoopback: false,
    now: () => nowMs,
  });
  try {
    const ownerGrant = createGrantFromProfile({
      id: "g-owner-undrain",
      label: "owner",
      profile: "owner",
      principalKind: "owner_session",
      grantedBy: "test",
    });
    const viewerGrant = createGrantFromProfile({
      id: "g-viewer-undrain",
      label: "viewer",
      profile: "viewer",
      principalKind: "operator_token",
      grantedBy: "test",
    });
    const opGrant = createGrantFromProfile({
      id: "g-op-undrain",
      label: "operator",
      profile: "operator",
      principalKind: "operator_token",
      grantedBy: "test",
    });
    const ownerAuth = { principalId: "owner:1", grant: ownerGrant, nowMs };
    const viewerAuth = { principalId: "viewer:1", grant: viewerGrant, nowMs };
    const opAuth = { principalId: "op:1", grant: opGrant, nowMs };

    const tok = await ctl.door.execute(
      "machines.token_create",
      { label: "box-undrain", ttlSeconds: 300 },
      ownerAuth,
    );
    const enrolled = await ctl.door.execute(
      "machines.enroll",
      {
        token: tok.token,
        publicKey: createUser().getPublicKey(),
        name: "box-undrain",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU 0", cpuCores: 2 }],
      },
      ownerAuth,
    );
    const mid = enrolled.machineId;
    await ctl.record.dispatch({
      type: "machine.wall_checked",
      machineId: mid,
      passed: true,
      proofDigest: "1".repeat(64),
    });
    await ctl.record.dispatch({
      type: "run.created",
      runId: "r-ud",
      campaignId: "c-ud",
      mode: "hill_climb",
      config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
    });
    // Degrade machine via 3 crash_infra jobs
    for (let i = 1; i <= 3; i += 1) {
      await ctl.record.dispatch({
        type: "job.dispatched",
        jobId: `j-ud-${i}`,
        runId: "r-ud",
        machineId: mid,
        deviceIds: ["cpu-0"],
        kind: "measure",
        deadlineAt: nowMs + 60_000,
      });
      await ctl.record.dispatch({
        type: "job.finished",
        jobId: `j-ud-${i}`,
        runId: "r-ud",
        machineId: mid,
        outcome: "crash_infra",
        error: "driver crash",
      });
    }
    assert.equal(ctl.record.getState().machines[mid]?.degraded, true);

    // Drain -> viewer forbidden on undrain -> operator succeeds
    await ctl.door.execute("machines.drain", { machineId: mid, reason: "maint" }, opAuth);
    assert.equal(ctl.record.getState().machines[mid]?.status, "draining");

    await assert.rejects(
      () => ctl.door.execute("machines.undrain", { machineId: mid }, viewerAuth),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Heartbeat recent -> undrain restores "online" WITHOUT clearing degraded!
    const ud1 = await ctl.door.execute(
      "machines.undrain",
      { machineId: mid, reason: "back" },
      { ...opAuth, nowMs },
    );
    assert.equal(ud1.status, "online");
    assert.equal(ctl.record.getState().machines[mid]?.status, "online");
    assert.equal(ctl.record.getState().machines[mid]?.degraded, true);
    assert.ok(ctl.record.getState().machines[mid]?.degradedReason);

    // Drain again, advance past heartbeat timeout -> undrain restores "offline"
    await ctl.door.execute("machines.drain", { machineId: mid }, opAuth);
    nowMs += 60_000;
    const ud2 = await ctl.door.execute(
      "machines.undrain",
      { machineId: mid },
      { ...opAuth, nowMs },
    );
    assert.equal(ud2.status, "offline");
    assert.equal(ctl.record.getState().machines[mid]?.status, "offline");
    assert.equal(ctl.record.getState().machines[mid]?.degraded, true);

    // Idempotent when already offline
    const ud3 = await ctl.door.execute(
      "machines.undrain",
      { machineId: mid },
      { ...opAuth, nowMs },
    );
    assert.equal(ud3.status, "offline");

    // Retire -> undrain rejects 409 CONFLICT
    await ctl.door.execute("machines.retire", { machineId: mid }, ownerAuth);
    await assert.rejects(
      () => ctl.door.execute("machines.undrain", { machineId: mid }, { ...ownerAuth, nowMs }),
      (err: unknown) => isThermiteError(err) && err.code === "CONFLICT",
    );
  } finally {
    await ctl.close();
    await bus.close();
    await sql.end();
  }
});
