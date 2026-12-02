import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createUser } from "@nats-io/nkeys";
import { CORE_ACTIONS, definePluginAction } from "@thermite/core/api";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import { createPluginHost } from "@thermite/core/plugin";
import { WebSocket } from "ws";
import { z } from "zod";
import { createControlServer, manifestToRunConfig, parseCampaignYaml } from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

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

test("control door: auth, REST + ThermiteClient, MCP policy filtering, revocation, audit, join & plugins", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-door-"));
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const ctrlKey = createUser().getPublicKey();
  const sysKey = createUser().getPublicKey();
  const natsConfPath = join(dir, "nats-users.conf");

  let doorRef: Awaited<ReturnType<typeof createControlServer>>["door"] | null = null;
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async (name, input, grant) => {
      if (!doorRef) throw new Error("door not ready");
      return doorRef.execute(name, input, { principalId: "plugin:demo", grant, nowMs: Date.now() });
    },
    registerPluginActions: (p, bindings) => doorRef?.registerPluginActions(p, bindings),
    unregisterPluginActions: (p) => doorRef?.unregisterPluginActions(p),
  });

  const ctl = await createControlServer({
    sql,
    bus,
    pluginHost,
    port: 0,
    secretKeyPath: join(dir, "secret.key"),
    natsUrl: "nats://127.0.0.1:4222",
    busCaPem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----",
    natsUsersConfig: { configPath: natsConfPath, controlPubKey: ctrlKey, systemPubKey: sysKey },
    noAuthLoopback: false,
  });
  doorRef = ctl.door;

  try {
    // 1. Public health check
    const healthRes = await fetch(`${ctl.url}/v1/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    assert.equal(health.ok, true);
    assert.equal(health.natsUrl, "nats://127.0.0.1:4222");
    assert.equal(health.wsFallbackUrl, ctl.wsFallbackUrl);
    assert.ok(String(health.busCaPem).includes("BEGIN CERTIFICATE"));

    // 2. Owner bootstrap, duplicate conflict, /v1/auth/me, logout, login
    const boot = await postJson(`${ctl.url}/v1/auth/bootstrap`, {
      username: "owner",
      password: "super-strong-password",
    });
    assert.equal(boot.status, 201);
    const bootCookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.ok(bootCookie.startsWith("thermite_session="));

    const dupBoot = await postJson(`${ctl.url}/v1/auth/bootstrap`, {
      username: "other",
      password: "another-strong-password",
    });
    assert.equal(dupBoot.status, 409);

    const meRes = await fetch(`${ctl.url}/v1/auth/me`, { headers: { cookie: bootCookie } });
    assert.equal(meRes.status, 200);

    await postJson(`${ctl.url}/v1/auth/logout`, {}, { cookie: bootCookie });
    const meAfterLogout = await fetch(`${ctl.url}/v1/auth/me`, { headers: { cookie: bootCookie } });
    assert.equal(meAfterLogout.status, 401);

    const login = await postJson(`${ctl.url}/v1/auth/login`, {
      username: "owner",
      password: "super-strong-password",
    });
    assert.equal(login.status, 200);
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    // 3. Mint tokens for all 4 profiles via ThermiteClient (using owner session cookie!)
    const ownerCookieClient = createThermiteClient({ baseUrl: ctl.url, headers: { cookie } });
    const ownerTok = await ownerCookieClient.call("tokens.create", {
      label: "owner-cli",
      principalKind: "owner_session",
      profile: "owner",
    });
    const viewerTok = await ownerCookieClient.call("tokens.create", {
      label: "dash-viewer",
      principalKind: "operator_token",
      profile: "viewer",
    });
    const opTok = await ownerCookieClient.call("tokens.create", {
      label: "ops-bot",
      principalKind: "operator_token",
      profile: "operator",
    });
    const delTok = await ownerCookieClient.call("tokens.create", {
      label: "auto-delegate",
      principalKind: "delegated_agent",
      profile: "autonomous_delegate",
    });

    const ownerClient = createThermiteClient({ baseUrl: ctl.url, token: ownerTok.token });
    const viewerClient = createThermiteClient({ baseUrl: ctl.url, token: viewerTok.token });
    const delClient = createThermiteClient({ baseUrl: ctl.url, token: delTok.token });

    // Query coercion on GET actions (`includeRevoked: true`, `limit: 5`)
    const listedTokens = await ownerClient.call("tokens.list", { includeRevoked: true });
    assert.equal(listedTokens.grants.length, 4);

    // 4. Full campaign -> run -> attempt -> need -> promotion -> settings -> kb -> plugins -> terminal round-trip
    const yaml = "name: matmul-fast\nmode: hill_climb\n";
    assert.equal((await viewerClient.call("campaigns.validate", { yaml })).valid, true);
    const cmp = await delClient.call("campaigns.create", { name: "matmul-fast", yaml });
    const run = await delClient.call("runs.start", { campaignId: cmp.campaignId, live: true });
    assert.equal(run.status, "running");

    const runsPage = await viewerClient.call("runs.list", { limit: 5, status: "running" });
    assert.equal(runsPage.runs.length, 1);
    assert.equal((await viewerClient.call("runs.get", { runId: run.runId })).live, true);

    // Submit attempt + need into record, exercise attempts/needs/promotions via autonomous_delegate
    await ctl.record.dispatch({
      type: "attempt.submitted",
      runId: run.runId,
      laneId: "lane-1",
      attemptId: "att-1",
      commitRef: "abc123",
      summary: "vectorize loop",
    });
    await ctl.record.dispatch({
      type: "need.opened",
      needId: "need-1",
      runId: run.runId,
      kind: "approval",
      scope: { attemptId: "att-1" },
      summary: "Check vectorize loop",
    });
    assert.equal(
      (await viewerClient.call("attempts.list", { runId: run.runId, limit: 10 })).attempts.length,
      1,
    );
    assert.equal(
      (await viewerClient.call("needs.list", { runId: run.runId, status: "open" })).needs.length,
      1,
    );
    await delClient.call("needs.resolve", { needId: "need-1", resolution: "approve" });
    assert.equal(
      (await delClient.call("promotions.approve", { runId: run.runId, attemptId: "att-1" }))
        .promoted,
      true,
    );
    assert.ok(
      (
        await delClient.call("attempts.rejudge", {
          runId: run.runId,
          attemptId: "att-1",
          reason: "verify",
        })
      ).jobId,
    );
    assert.equal(
      (
        await delClient.call("attempts.invalidate", {
          runId: run.runId,
          attemptId: "att-1",
          reason: "flake",
        })
      ).invalidated,
      true,
    );

    await delClient.call("runs.pause", { runId: run.runId, reason: "check" });
    await delClient.call("runs.resume", { runId: run.runId });
    await delClient.call("runs.update_config", { runId: run.runId, patch: { live: false } });
    await delClient.call("terminal.input", {
      runId: run.runId,
      laneId: "lane-1",
      data: "status\n",
    });
    assert.ok(bus.liveMessages.some((m) => m.subject === `t.run.${run.runId}.live.terminal`));
    await delClient.call("runs.close", { runId: run.runId });

    // Settings, KB, plugins
    await delClient.call("settings.update", { patch: { theme: { preset: "zinc" } } });
    const sOut = await viewerClient.call("settings.get", { section: "theme" });
    assert.deepEqual(sOut.settings.theme, { preset: "zinc" });

    const col = await delClient.call("kb.collection_create", { name: "notes", kind: "shared" });
    assert.equal(
      (await viewerClient.call("kb.collections_list", { kind: "shared" })).collections.length,
      1,
    );
    await delClient.call("kb.item_write", {
      collectionId: col.collectionId,
      title: "SIMD",
      content: "AVX2 win",
      kind: "note",
    });
    assert.equal(
      (
        await viewerClient.call("kb.search", {
          query: "AVX2",
          include_transcripts: false,
          limit: 10,
        })
      ).hits.length,
      1,
    );

    await ownerClient.call("plugins.install", { source: "demo/git-sync" });
    assert.equal((await viewerClient.call("plugins.list", {})).plugins.length, 1);
    await ownerClient.call("plugins.uninstall", { pluginName: "git-sync" });

    // 5. Policy-filtered MCP tools/list & tools/call across all 4 profiles
    const mcp = (tok: string, method: string, params?: unknown, extra?: Record<string, string>) =>
      postJson(
        `${ctl.url}/mcp`,
        { jsonrpc: "2.0", id: 1, method, params },
        { authorization: `Bearer ${tok}`, ...extra },
      );

    const init = await mcp(viewerTok.token, "initialize");
    assert.equal(init.status, 200);
    assert.equal((init.body.result as Record<string, unknown>).protocolVersion, "2025-03-26");

    const listNames = async (tok: string) => {
      const r = await mcp(tok, "tools/list");
      assert.equal(r.status, 200);
      const tools = ((r.body.result as { tools: Array<{ name: string }> }).tools ?? []).map(
        (t) => t.name,
      );
      return new Set(tools);
    };

    const viewerTools = await listNames(viewerTok.token);
    const opTools = await listNames(opTok.token);
    const delTools = await listNames(delTok.token);
    const ownerTools = await listNames(ownerTok.token);

    assert.equal(ownerTools.size, CORE_ACTIONS.length);
    assert.ok(viewerTools.has("runs_list") && viewerTools.has("machines_list"));
    assert.ok(!viewerTools.has("runs_start") && !viewerTools.has("tokens_create"));
    assert.ok(opTools.has("runs_start") && opTools.has("attempts_rejudge"));
    assert.ok(!opTools.has("promotions_approve") && !opTools.has("tokens_create"));
    assert.ok(
      delTools.has("promotions_approve") &&
        delTools.has("runs_close") &&
        delTools.has("needs_resolve"),
    );
    assert.ok(!delTools.has("tokens_create") && !delTools.has("plugins_install"));

    // MCP tools/call: viewer allowed on runs_list, forbidden on tokens_create
    const mcpRead = await mcp(viewerTok.token, "tools/call", { name: "runs_list", arguments: {} });
    assert.ok(mcpRead.body.result);
    const mcpDenied = await mcp(viewerTok.token, "tools/call", {
      name: "tokens_create",
      arguments: { label: "x", principalKind: "ci_token", profile: "owner" },
    });
    assert.equal((mcpDenied.body.error as { code: number }).code, -32003);

    // 6. Immediate token revocation blocks both REST and MCP
    await ownerClient.call("tokens.revoke", { grantId: viewerTok.grant.id });
    await assert.rejects(
      () => viewerClient.call("runs.list", {}),
      (err) => isThermiteError(err) && err.code === "UNAUTHORIZED" && err.status === 401,
    );
    const mcpRevoked = await mcp(viewerTok.token, "tools/list");
    assert.equal(mcpRevoked.status, 401);
    assert.equal((mcpRevoked.body.error as { code: number }).code, -32001);

    // 7. run_worker / run_advisor hard-blocked on BOTH REST and MCP even with owner token!
    for (const role of ["run_worker", "run_advisor"]) {
      const restRes = await fetch(`${ctl.url}/v1/runs`, {
        headers: { authorization: `Bearer ${ownerTok.token}`, "x-thermite-internal-role": role },
      });
      assert.equal(restRes.status, 403);
      const mcpRes = await mcp(ownerTok.token, "tools/list", undefined, {
        "x-thermite-internal-role": role,
      });
      assert.equal(mcpRes.status, 403);
      assert.equal((mcpRes.body.error as { code: number }).code, -32003);
    }

    // Malformed JSON on /mcp -> HTTP 400 + JSON-RPC -32700 Parse error (never -32001)
    const badMcpRes = await fetch(`${ctl.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ownerTok.token}`,
      },
      body: "{not-json",
    });
    assert.equal(badMcpRes.status, 400);
    const badMcpBody = (await badMcpRes.json()) as { error: { code: number } };
    assert.equal(badMcpBody.error.code, -32700);

    // 8. Machine join preflight (non-destructive) + enroll + drain + retire + NATS config sync
    const jt = await ownerClient.call("machines.token_create", {
      label: "linux-box",
      ttlSeconds: 600,
    });
    const pf1 = await postJson(`${ctl.url}/v1/machines/preflight`, { token: jt.token });
    const pf2 = await postJson(`${ctl.url}/v1/machines/preflight`, { token: jt.token });
    assert.equal(pf1.status, 200);
    assert.equal(pf2.status, 200);
    assert.equal(pf1.body.valid, true);

    // Invalid NKey MUST fail WITHOUT burning the join token!
    const badEnroll = await postJson(`${ctl.url}/v1/machines/enroll`, {
      token: jt.token,
      publicKey: "NOT_VALID_NKEY",
      name: "linux-box",
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
      devices: [{ id: "cpu-0", kind: "cpu", name: "x86" }],
    });
    assert.equal(badEnroll.status, 400);
    assert.equal(
      (await postJson(`${ctl.url}/v1/machines/preflight`, { token: jt.token })).status,
      200,
    );

    // Valid Ed25519 NKey enrollment burns token, persists machine, configures NATS + reloads!
    const runnerKey = createUser().getPublicKey();
    const okEnroll = await postJson(`${ctl.url}/v1/machines/enroll`, {
      token: jt.token,
      publicKey: runnerKey,
      name: "linux-box",
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
      devices: [{ id: "cpu-0", kind: "cpu", name: "x86", capabilities: ["cpu"] }],
    });
    assert.equal(okEnroll.status, 200);
    const machineId = String(okEnroll.body.machineId);
    assert.ok(bus.consumers.has(`runner-${machineId}`));
    assert.ok(bus.lastUsersConfig?.includes(runnerKey));
    const reloadsAfterEnroll = bus.reloadCount;
    assert.ok(reloadsAfterEnroll >= 1);

    // Join token is now consumed (preflight & second enroll rejected with 401).
    assert.equal(
      (await postJson(`${ctl.url}/v1/machines/preflight`, { token: jt.token })).status,
      401,
    );
    assert.equal(
      (
        await postJson(`${ctl.url}/v1/machines/enroll`, {
          token: jt.token,
          publicKey: createUser().getPublicKey(),
          name: "x",
          wallPlugin: "w",
          wallVersion: "1",
          devices: [],
        })
      ).status,
      401,
    );

    // Bus heartbeat updates telemetry without adding to thermite_events.
    const evBeforeHb = (await ctl.record.listEvents()).length;
    const rPort = bus.createRunnerPort(machineId);
    await rPort.publishHeartbeat({
      devices: [{ id: "cpu-0", drained: true, utilizationPct: 12 }],
      activeJobs: [],
    });
    assert.equal(ctl.record.getState().machines[machineId]?.telemetry[0]?.utilizationPct, 12);
    assert.equal((await ctl.record.listEvents()).length, evBeforeHb);

    // Bus job result routes straight into record.dispatch("job.finished")!
    await ctl.record.dispatch({
      type: "machine.wall_checked",
      machineId,
      passed: true,
      proofDigest: "sha256:ok",
    });
    const run2 = await delClient.call("runs.start", { campaignId: cmp.campaignId });
    await ctl.record.dispatch({
      type: "job.dispatched",
      jobId: "job-bus-1",
      runId: run2.runId,
      machineId,
      deviceIds: ["cpu-0"],
      kind: "measure",
      deadlineAt: Date.now() + 60_000,
    });
    await rPort.publishJobResult({
      jobId: "job-bus-1",
      runId: run2.runId,
      machineId,
      outcome: "ok",
      metrics: { primary: 0.42 },
    });
    assert.equal(ctl.record.getState().jobs["job-bus-1"]?.status, "finished");
    assert.equal(ctl.record.getState().jobs["job-bus-1"]?.outcome, "ok");
    await rPort.close();

    // Machine list, get, dry_run, drain, retire (retire removes NKey & reloads NATS).
    assert.equal((await ownerClient.call("machines.get", { machineId })).name, "linux-box");
    assert.equal(
      (await ownerClient.call("campaigns.dry_run", { yaml })).matchedMachines.includes(machineId),
      true,
    );
    await ownerClient.call("machines.drain", { machineId });
    assert.equal((await ownerClient.call("machines.get", { machineId })).status, "draining");
    await ownerClient.call("machines.retire", { machineId });
    assert.equal((await ownerClient.call("machines.get", { machineId })).status, "retired");
    assert.ok(bus.reloadCount > reloadsAfterEnroll);
    assert.ok(!bus.lastUsersConfig?.includes(runnerKey));

    // 9. Dynamic plugin actions + raw route + raw WebSocket upgrade
    await pluginHost.load({
      manifest: {
        name: "demo-ext",
        version: "0.1.0",
        description: "Demo",
        license: "Apache-2.0",
        extensions: { "com.usethermite": { minThermite: "1.0.0" } },
      },
      setup(t) {
        t.registerActions([
          definePluginAction(
            {
              name: "demo.echo",
              summary: "Echo text.",
              capability: "demo-ext:echo",
              http: { method: "POST", path: "/v1/demo/echo" },
              input: z.object({ text: z.string() }),
              output: z.object({ echoed: z.string() }),
            },
            (i) => ({ echoed: i.text }),
          ),
        ]);
        t.route("GET", "/ping", () => ({ status: 200, body: { pong: true } }));
        t.socket("/ws", (ws) => {
          ws.onMessage((d) => ws.send(`echo:${String(d)}`));
        });
      },
    });
    const echoRes = await postJson(
      `${ctl.url}/v1/demo/echo`,
      { text: "hi" },
      { authorization: `Bearer ${ownerTok.token}` },
    );
    assert.equal(echoRes.status, 200);
    assert.equal(echoRes.body.echoed, "hi");
    // Dynamic plugin action also appears in MCP tools/list for autonomous_delegate (`plugin:*`) & owner!
    assert.ok((await listNames(delTok.token)).has("demo_echo"));
    assert.ok((await listNames(ownerTok.token)).has("demo_echo"));
    const pingRes = await fetch(`${ctl.url}/v1/plugins/demo-ext/ping`);
    assert.deepEqual(await pingRes.json(), { pong: true });

    const wsReply = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`${ctl.url.replace("http", "ws")}/v1/plugins/demo-ext/ws`);
      ws.once("open", () => ws.send("hello"));
      ws.once("message", (d) => {
        ws.close();
        resolve(String(d));
      });
      ws.once("error", reject);
    });
    assert.equal(wsReply, "echo:hello");

    // 10. Audit table verified in Postgres!
    const audits = await sql<{ action: string; principal_id: string; ok: boolean }>`
      SELECT action, principal_id, ok FROM thermite_audit ORDER BY id ASC`;
    assert.ok(audits.length >= 15);
    assert.ok(audits.some((a) => a.action === "campaigns.create" && a.ok === true));
    assert.ok(audits.some((a) => a.action === "machines.enroll" && a.ok === true));
    assert.ok(audits.some((a) => a.action === "runs.list" && a.ok === true));
  } finally {
    await ctl.close();
    await bus.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("mcp: classifies unexpected DB failures as HTTP 500 / JSON-RPC -32603", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({ sql, port: 0, noAuthLoopback: false });
  try {
    await sql.end();
    const res = await fetch(`${ctl.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer thm_tok_any" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 500);
    const body = (await res.json()) as { error: { code: number } };
    assert.equal(body.error.code, -32603);
  } finally {
    await ctl.close();
  }
});

test("machines.enroll cleans up thermite_machines row when syncUsersConfig/reloadServer fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-door-enroll-rb-"));
  const sql = await createTestPgSql();
  const baseBus = createTestBus();
  let failReload = true;
  const flakyBus: typeof baseBus = {
    ...baseBus,
    async reloadServer() {
      if (failReload) {
        throw new ThermiteError("INTERNAL", "NATS server reload failed: simulated error");
      }
      return baseBus.reloadServer();
    },
    async syncUsersConfig(opts) {
      await baseBus.syncUsersConfig(opts);
      if (failReload) {
        throw new ThermiteError("INTERNAL", "NATS server reload failed: simulated error");
      }
    },
  };
  const ctl = await createControlServer({
    sql,
    bus: flakyBus,
    port: 0,
    noAuthLoopback: true,
    natsUsersConfig: {
      configPath: join(dir, "nats-users.conf"),
      controlPubKey: createUser().getPublicKey(),
      systemPubKey: createUser().getPublicKey(),
    },
  });
  try {
    const client = createThermiteClient({ baseUrl: ctl.url });
    const runnerKey = createUser().getPublicKey();
    const jt1 = await client.call("machines.token_create", {
      label: "flaky-node",
      ttlSeconds: 300,
    });
    const failedEnroll = await postJson(`${ctl.url}/v1/machines/enroll`, {
      token: jt1.token,
      publicKey: runnerKey,
      name: "flaky-node",
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (8 cores)", cpuCores: 8 }],
    });
    assert.equal(failedEnroll.status, 500);

    // Zero phantom zombie machine rows in Postgres or in-memory state!
    const rows = await sql`SELECT machine_id FROM thermite_machines`;
    assert.equal(rows.length, 0);
    assert.equal((await client.call("machines.list", {})).machines.length, 0);
    assert.equal(Object.keys(ctl.record.getState().machines).length, 0);

    // Once NATS reload recovers, re-enrolling with the same publicKey succeeds cleanly!
    failReload = false;
    const jt2 = await client.call("machines.token_create", {
      label: "flaky-node",
      ttlSeconds: 300,
    });
    const okEnroll = await postJson(`${ctl.url}/v1/machines/enroll`, {
      token: jt2.token,
      publicKey: runnerKey,
      name: "flaky-node",
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (8 cores)", cpuCores: 8 }],
    });
    assert.equal(okEnroll.status, 200);
    assert.equal((await client.call("machines.list", {})).machines.length, 1);
  } finally {
    await ctl.close();
    await baseBus.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("resources support: parseCampaignYaml (camelCase + snake_case), manifestToRunConfig, campaigns.dry_run, runs.start/get/list", async () => {
  // 1. parseCampaignYaml parses camelCase & snake_case resources
  const camelParsed = parseCampaignYaml(
    `name: res-camel
mode: hill_climb
run: ./bench
resources:
  cpuCores: 4
  memoryMb: 8192
  gpuCount: 1
  gpuMemoryMb: 12288
  machineId: m_pinned_1
`,
    { strict: true },
  );
  assert.equal(camelParsed.valid, true);
  assert.deepEqual(camelParsed.manifest?.resources, {
    cpuCores: 4,
    memoryMb: 8192,
    gpuCount: 1,
    gpuMemoryMb: 12288,
    machineId: "m_pinned_1",
  });

  const snakeParsed = parseCampaignYaml(
    `name: res-snake
mode: hill_climb
run: ./bench
resources:
  cpu_cores: 2.5
  memory_mb: 4096
  gpu_count: 2
  gpu_memory_mb: 16384
  machine_id: m_pinned_2
`,
    { strict: true },
  );
  assert.equal(snakeParsed.valid, true);
  assert.deepEqual(snakeParsed.manifest?.resources, {
    cpuCores: 2.5,
    memoryMb: 4096,
    gpuCount: 2,
    gpuMemoryMb: 16384,
    machineId: "m_pinned_2",
  });

  // manifestToRunConfig carries & merges resources cleanly
  assert.ok(camelParsed.manifest);
  const cfgBase = manifestToRunConfig(camelParsed.manifest);
  assert.deepEqual(cfgBase.resources, {
    cpuCores: 4,
    memoryMb: 8192,
    gpuCount: 1,
    gpuMemoryMb: 12288,
    machineId: "m_pinned_1",
  });
  const cfgMerged = manifestToRunConfig(camelParsed.manifest, {
    resources: { cpuCores: 8, memoryMb: 16384 },
  });
  assert.deepEqual(cfgMerged.resources, {
    cpuCores: 8,
    memoryMb: 16384,
    gpuCount: 1,
    gpuMemoryMb: 12288,
    machineId: "m_pinned_1",
  });

  // 2. Door round-trip: runs.start persists resources in runs.get + runs.list, omits when unset, and dry_run summarizes HW
  const sql = await createTestPgSql();
  const ctl = await createControlServer({ sql, port: 0, noAuthLoopback: true });
  try {
    const client = createThermiteClient({ baseUrl: ctl.url });

    // Enroll a machine with CPU cores, RAM, and GPU VRAM for dry_run summary
    const jt = await client.call("machines.token_create", { label: "hw-box", ttlSeconds: 300 });
    const enr = await postJson(`${ctl.url}/v1/machines/enroll`, {
      token: jt.token,
      publicKey: createUser().getPublicKey(),
      name: "hw-box",
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "EPYC CPU (12 cores)",
          cpuCores: 12,
          memoryBytes: 32 * 1024 * 1024 * 1024,
          capabilities: ["cpu"],
        },
        {
          id: "cuda-0",
          kind: "cuda",
          name: "RTX GPU",
          memoryBytes: 24 * 1024 * 1024 * 1024,
          capabilities: ["cuda", "gpu"],
        },
      ],
    });
    assert.equal(enr.status, 200);

    const dry = await client.call("campaigns.dry_run", {
      yaml: "name: hw-demo\nmode: hill_climb\ndevice: cpu\nrun: ./bench\n",
    });
    assert.equal(dry.valid, true);
    assert.ok(dry.planSummary.includes("hill_climb on cpu"));
    assert.ok(dry.planSummary.includes("1 machines"));
    assert.ok(dry.planSummary.includes("12 CPU cores"));
    assert.ok(dry.planSummary.includes("32 GiB RAM"));
    assert.ok(dry.planSummary.includes("1 GPU (24 GiB VRAM)"));
    assert.ok(dry.planSummary.includes("limits:"));

    // Campaign without manifest resources
    const cmpPlain = await client.call("campaigns.create", {
      name: "plain-cmp",
      yaml: "name: plain-cmp\nmode: hill_climb\nrun: ./bench\n",
    });

    // Run without resources keeps exact previous keys on runs.list (no `resources` key)
    const runNoRes = await client.call("runs.start", { campaignId: cmpPlain.campaignId });
    const listAfterPlain = await client.call("runs.list", { campaignId: cmpPlain.campaignId });
    const plainItem = listAfterPlain.runs.find((r) => r.runId === runNoRes.runId);
    assert.ok(plainItem);
    assert.equal(Object.hasOwn(plainItem, "resources"), false);

    // Run with top-level resources persists in runs.get (config.resources & resources) and runs.list (resources)
    const runWithRes = await client.call("runs.start", {
      campaignId: cmpPlain.campaignId,
      resources: {
        cpuCores: 6,
        memoryMb: 12288,
        gpuCount: 1,
        gpuMemoryMb: 16384,
        machineId: String(enr.body.machineId),
      },
    });
    const expectedRes = {
      cpuCores: 6,
      memoryMb: 12288,
      gpuCount: 1,
      gpuMemoryMb: 16384,
      machineId: String(enr.body.machineId),
    };
    const gotWithRes = await client.call("runs.get", { runId: runWithRes.runId });
    assert.deepEqual(gotWithRes.config.resources, expectedRes);
    assert.deepEqual(gotWithRes.resources, expectedRes);
    const listAll = await client.call("runs.list", { campaignId: cmpPlain.campaignId });
    const resItem = listAll.runs.find((r) => r.runId === runWithRes.runId);
    assert.deepEqual(resItem?.resources, expectedRes);

    // Campaign with snake_case manifest resources merged with partial top-level override
    const cmpManifest = await client.call("campaigns.create", {
      name: "manifest-res",
      yaml: "name: manifest-res\nmode: hill_climb\nrun: ./bench\nresources:\n  cpu_cores: 4\n  memory_mb: 8192\n",
    });
    const runMerged = await client.call("runs.start", {
      campaignId: cmpManifest.campaignId,
      resources: { cpuCores: 8 },
    });
    const gotMerged = await client.call("runs.get", { runId: runMerged.runId });
    assert.deepEqual(gotMerged.config.resources, { cpuCores: 8, memoryMb: 8192 });

    // Invalid configOverrides.resources rejected with VALIDATION_ERROR
    await assert.rejects(
      () =>
        client.call("runs.start", {
          campaignId: cmpPlain.campaignId,
          configOverrides: { resources: { cpuCores: -4 } },
        }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("machines wall diagnostics, lastHeartbeatAt, POST /v1/machines/:machineId/reverify authz/fallback, and dry_run headroom warnings", async () => {
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const ctl = await createControlServer({ sql, bus, port: 0, noAuthLoopback: false });
  try {
    const boot = await postJson(`${ctl.url}/v1/auth/bootstrap`, {
      username: "owner",
      password: "strong-owner-password",
    });
    assert.equal(boot.status, 201);
    const cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerClient = createThermiteClient({ baseUrl: ctl.url, headers: { cookie } });
    const viewerTok = await ownerClient.call("tokens.create", {
      label: "diag-viewer",
      principalKind: "operator_token",
      profile: "viewer",
    });
    const ownerTok = await ownerClient.call("tokens.create", {
      label: "diag-owner",
      principalKind: "operator_token",
      profile: "owner",
    });

    const jt = await ownerClient.call("machines.token_create", {
      label: "diag-box",
      ttlSeconds: 300,
    });
    const enr = await postJson(`${ctl.url}/v1/machines/enroll`, {
      token: jt.token,
      publicKey: createUser().getPublicKey(),
      name: "diag-box",
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "CPU (8 cores)",
          cpuCores: 8,
          memoryBytes: 16 * 1024 * 1024 * 1024,
          capabilities: ["cpu"],
        },
      ],
    });
    assert.equal(enr.status, 200);
    const machineId = String(enr.body.machineId);

    // Before wall check or heartbeat, optional diagnostic fields are omitted
    const beforeGet = await ownerClient.call("machines.get", { machineId });
    assert.equal(Object.hasOwn(beforeGet, "wallDetail"), false);
    assert.equal(Object.hasOwn(beforeGet, "wallProofDigest"), false);
    assert.equal(Object.hasOwn(beforeGet, "lastHeartbeatAt"), false);

    // Heartbeat + failed wall check populate lastHeartbeatAt, wallDetail, wallProofDigest on both get and list
    const rPort = bus.createRunnerPort(machineId);
    try {
      await rPort.publishHeartbeat({
        devices: [{ id: "cpu-0", drained: true, utilizationPct: 5 }],
        activeJobs: [],
      });
    } finally {
      await rPort.close();
    }
    const hbMs = ctl.record.getState().machines[machineId]?.lastHeartbeatAt;
    assert.equal(typeof hbMs, "number");
    const expectedHbIso = new Date(hbMs ?? 0).toISOString();

    await ctl.record.dispatch({
      type: "machine.wall_checked",
      machineId,
      passed: false,
      proofDigest: "invalid:self_test_1",
      detail: "self_test missing valid 64-hex wall proof digest",
    });

    const afterFailGet = await ownerClient.call("machines.get", { machineId });
    assert.equal(afterFailGet.wallPassed, false);
    assert.equal(afterFailGet.wallDetail, "self_test missing valid 64-hex wall proof digest");
    assert.equal(afterFailGet.wallProofDigest, "invalid:self_test_1");
    assert.equal(afterFailGet.lastHeartbeatAt, expectedHbIso);

    const afterFailList = await ownerClient.call("machines.list", {});
    const listEntry = afterFailList.machines.find((m) => m.machineId === machineId);
    assert.ok(listEntry);
    assert.equal(listEntry.wallDetail, "self_test missing valid 64-hex wall proof digest");
    assert.equal(listEntry.wallProofDigest, "invalid:self_test_1");
    assert.equal(listEntry.lastHeartbeatAt, expectedHbIso);

    // POST /v1/machines/:machineId/reverify enforces authz (401/403), 404, 202 (online & draining), and 409 (retired)
    const noAuth = await fetch(`${ctl.url}/v1/machines/${machineId}/reverify`, { method: "POST" });
    assert.equal(noAuth.status, 401);

    const viewerRes = await fetch(`${ctl.url}/v1/machines/${machineId}/reverify`, {
      method: "POST",
      headers: { authorization: `Bearer ${viewerTok.token}` },
    });
    assert.equal(viewerRes.status, 403);

    const missingRes = await fetch(`${ctl.url}/v1/machines/m_nonexistent/reverify`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerTok.token}` },
    });
    assert.equal(missingRes.status, 404);

    const onlineRes = await fetch(`${ctl.url}/v1/machines/${machineId}/reverify`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerTok.token}` },
    });
    assert.equal(onlineRes.status, 202);
    assert.equal(onlineRes.headers.get("cache-control"), "no-store");
    assert.deepEqual(await onlineRes.json(), { queued: true, machineId });

    await ownerClient.call("machines.drain", { machineId });
    const drainingRes = await fetch(`${ctl.url}/v1/machines/${machineId}/reverify`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerTok.token}` },
    });
    assert.equal(drainingRes.status, 202);
    assert.deepEqual(await drainingRes.json(), { queued: true, machineId });

    await ownerClient.call("machines.retire", { machineId });
    const retiredRes = await fetch(`${ctl.url}/v1/machines/${machineId}/reverify`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerTok.token}` },
    });
    assert.equal(retiredRes.status, 409);

    // campaigns.dry_run warns when remaining unallocated headroom is lower than requested
    const jt2 = await ownerClient.call("machines.token_create", {
      label: "headroom-box",
      ttlSeconds: 300,
    });
    const enr2 = await postJson(`${ctl.url}/v1/machines/enroll`, {
      token: jt2.token,
      publicKey: createUser().getPublicKey(),
      name: "headroom-box",
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "CPU (8 cores)",
          cpuCores: 8,
          memoryBytes: 16 * 1024 * 1024 * 1024,
          capabilities: ["cpu"],
        },
      ],
    });
    assert.equal(enr2.status, 200);

    const cmp = await ownerClient.call("campaigns.create", {
      name: "headroom-cmp",
      yaml: "name: headroom-cmp\nmode: hill_climb\ndevice: cpu\nrun: ./bench\n",
    });
    const runA = await ownerClient.call("runs.start", {
      campaignId: cmp.campaignId,
      resources: { cpuCores: 4, memoryMb: 8192 },
    });

    const dryOver = await ownerClient.call("campaigns.dry_run", {
      yaml: "name: dry-over\nmode: hill_climb\ndevice: cpu\nrun: ./bench\nresources:\n  cpuCores: 6\n",
    });
    assert.equal(dryOver.valid, true);
    assert.ok(
      dryOver.warnings.some((w) => /Not enough free compute/i.test(w) && /4\/8 CPU cores/.test(w)),
      `Expected headroom warning, got: ${JSON.stringify(dryOver.warnings)}`,
    );

    const dryFits = await ownerClient.call("campaigns.dry_run", {
      yaml: "name: dry-fits\nmode: hill_climb\ndevice: cpu\nrun: ./bench\nresources:\n  cpuCores: 4\n",
    });
    assert.equal(dryFits.valid, true);
    assert.equal(
      dryFits.warnings.some((w) => /Not enough free compute/i.test(w)),
      false,
    );

    // Closing run A releases its 4 cores so dry_run for 6 cores no longer warns
    await ownerClient.call("runs.close", { runId: runA.runId });
    const dryAfterClose = await ownerClient.call("campaigns.dry_run", {
      yaml: "name: dry-over\nmode: hill_climb\ndevice: cpu\nrun: ./bench\nresources:\n  cpuCores: 6\n",
    });
    assert.equal(
      dryAfterClose.warnings.some((w) => /Not enough free compute/i.test(w)),
      false,
    );
  } finally {
    await ctl.close();
    await bus.close();
    await sql.end();
  }
});
