import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createUser } from "@nats-io/nkeys";
import { defineAction, definePluginAction } from "@thermite/core/api";
import { createThermiteClient } from "@thermite/core/client";
import { ThermiteError } from "@thermite/core/errors";
import { createPluginHost } from "@thermite/core/plugin";
import { z } from "zod";
import {
  type ControlBus,
  createControlRecord,
  createControlServer,
  type MachineHeartbeatMessage,
  migrateControlDb,
  parseHeartbeatMessage,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

async function reqJson(
  url: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await fetch(url, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("parseHeartbeatMessage preserves valid opaque transport <= 64 chars and strips invalid values", () => {
  const base = { machineId: "m_1", devices: [], activeJobs: [], at: 1_000 };
  assert.equal(
    parseHeartbeatMessage({ ...base, transport: "  webrtc_p2p  " }).transport,
    "webrtc_p2p",
  );
  assert.equal(
    parseHeartbeatMessage({ ...base, transport: "x".repeat(64) }).transport,
    "x".repeat(64),
  );
  assert.equal("transport" in parseHeartbeatMessage(base), false);
  assert.equal("transport" in parseHeartbeatMessage({ ...base, transport: "   " }), false);
  assert.equal("transport" in parseHeartbeatMessage({ ...base, transport: 123 }), false);
  assert.equal("transport" in parseHeartbeatMessage({ ...base, transport: "x".repeat(65) }), false);
});

test("heartbeat transport surfaces on machines.list/get and is stripped before EVENTS and reducer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-p2p-hb-"));
  const sql = await createTestPgSql();
  const innerBus = createTestBus();
  const hbHandlers: Array<(msg: MachineHeartbeatMessage) => void | Promise<void>> = [];
  const bus: ControlBus = {
    ...innerBus,
    async subscribeHeartbeats(h) {
      hbHandlers.push(h);
      return innerBus.subscribeHeartbeats(h);
    },
  };

  await migrateControlDb(sql);
  const realRecord = await createControlRecord({ sql, bus });
  const dispatched: Record<string, unknown>[] = [];
  const record = {
    ...realRecord,
    async dispatch(ev: Parameters<typeof realRecord.dispatch>[0]) {
      dispatched.push({ ...(ev as unknown as Record<string, unknown>) });
      return realRecord.dispatch(ev);
    },
  };

  const ctl = await createControlServer({
    sql,
    bus,
    record,
    skipMigrate: true,
    port: 0,
    secretKeyPath: join(dir, "secret.key"),
    natsUrl: "nats://127.0.0.1:4222",
    noAuthLoopback: false,
  });

  try {
    const boot = await reqJson(`${ctl.url}/v1/auth/bootstrap`, "POST", {
      username: "owner",
      password: "super-strong-password",
    });
    assert.equal(boot.status, 201);
    const loginRes = await fetch(`${ctl.url}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "super-strong-password" }),
    });
    const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const client = createThermiteClient({ baseUrl: ctl.url, headers: { cookie } });

    const joinTok = await client.call("machines.token_create", { label: "p2p-node" });
    const runnerPub = createUser().getPublicKey();
    const enrolled = await reqJson(`${ctl.url}/v1/machines/enroll`, "POST", {
      token: joinTok.token,
      publicKey: runnerPub,
      name: "p2p-node-01",
      wallPlugin: "wall-os",
      wallVersion: "1.0.0",
      devices: [{ id: "cpu0", kind: "cpu", name: "CPU" }],
    });
    assert.equal(enrolled.status, 200);
    const machineId = String(enrolled.body.machineId);

    const beforeGet = await client.call("machines.get", { machineId });
    assert.equal("transport" in beforeGet, false);
    const beforeList = await client.call("machines.list", {});
    assert.equal("transport" in (beforeList.machines[0] ?? {}), false);

    const emitHb = async (msg: MachineHeartbeatMessage) => {
      assert.ok(hbHandlers.length >= 1, "control server should subscribe to heartbeats");
      for (const h of hbHandlers) await h(msg);
    };
    await emitHb({
      machineId,
      devices: [{ id: "cpu0", utilizationPct: 12, drained: true }],
      activeJobs: [],
      at: Date.now(),
      transport: "webrtc_p2p",
    });

    assert.equal(ctl.machineTransports.get(machineId), "webrtc_p2p");
    const afterGet = await client.call("machines.get", { machineId });
    assert.equal(afterGet.transport, "webrtc_p2p");
    const afterList = await client.call("machines.list", {});
    assert.equal(
      afterList.machines.find((m) => m.machineId === machineId)?.transport,
      "webrtc_p2p",
    );

    // Verify transport is strictly stripped before record.dispatch, EVENTS, live deltas, and reducer state.
    const hbDispatches = dispatched.filter((e) => e.type === "machine.heartbeat");
    assert.equal(hbDispatches.length, 1);
    assert.equal("transport" in (hbDispatches[0] ?? {}), false);
    assert.ok(innerBus.liveMessages.length >= 1);
    for (const live of innerBus.liveMessages) {
      assert.equal("transport" in ((live.data ?? {}) as Record<string, unknown>), false);
    }
    for (const ev of await ctl.record.listEvents()) {
      assert.equal("transport" in (ev.event as Record<string, unknown>), false);
    }
    for (const pub of innerBus.events) {
      const payload = pub.payload as { event?: Record<string, unknown> } | undefined;
      assert.equal("transport" in (payload?.event ?? {}), false);
    }
    const reducedMachine = ctl.record.getState().machines[machineId] as Record<string, unknown>;
    assert.equal("transport" in reducedMachine, false);

    // Updating transport replaces cached value; oversized or omitted transport clears it safely.
    await emitHb({
      machineId,
      devices: [{ id: "cpu0", utilizationPct: 5, drained: true }],
      activeJobs: [],
      at: Date.now(),
      transport: "direct_nats",
    });
    assert.equal((await client.call("machines.get", { machineId })).transport, "direct_nats");

    await emitHb({
      machineId,
      devices: [{ id: "cpu0", utilizationPct: 5, drained: true }],
      activeJobs: [],
      at: Date.now(),
      transport: "x".repeat(65),
    });
    assert.equal("transport" in (await client.call("machines.get", { machineId })), false);
  } finally {
    await ctl.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("viaWebPairing propagates on REST and POST /mcp while internal callers stay 403 FORBIDDEN", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-p2p-wp-"));
  const sql = await createTestPgSql();
  const bus = createTestBus();

  let doorRef: Awaited<ReturnType<typeof createControlServer>>["door"] | null = null;
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async (name, input, grant) => {
      if (!doorRef) throw new Error("door not ready");
      return doorRef.execute(name, input, {
        principalId: "plugin:seam-probe",
        grant,
        nowMs: Date.now(),
      });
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
    noAuthLoopback: false,
  });
  doorRef = ctl.door;

  try {
    const echoDef = defineAction({
      name: "seam.echo",
      summary: "Echo web-pairing context flag.",
      capability: "seam-probe:read",
      http: { method: "POST", path: "/v1/seam/echo" },
      input: z.object({}),
      output: z.object({
        viaWebPairing: z.boolean(),
        ctxFlag: z.boolean(),
        principalId: z.string(),
      }),
    });
    const adminDef = defineAction({
      name: "seam.admin",
      summary: "Admin action denied when proxied via web pairing.",
      capability: "seam-probe:manage",
      http: { method: "POST", path: "/v1/seam/admin" },
      input: z.object({}),
      output: z.object({ ok: z.literal(true) }),
    });

    await pluginHost.load({
      manifest: {
        name: "seam-probe",
        version: "1.0.0",
        description: "Host seam verification plugin.",
        license: "Apache-2.0",
        extensions: { "com.usethermite": { minThermite: "1.0.0" } },
      },
      setup(t) {
        t.registerActions([
          definePluginAction(echoDef, (_input, ctx) => ({
            viaWebPairing: Boolean(ctx.auth.viaWebPairing),
            ctxFlag: Boolean(ctx.viaWebPairing),
            principalId: ctx.auth.principalId,
          })),
          definePluginAction(adminDef, (_input, ctx) => {
            if (ctx.auth.viaWebPairing) {
              throw new ThermiteError("FORBIDDEN", "Admin action blocked via web pairing.");
            }
            return { ok: true as const };
          }),
        ]);
      },
    });

    const boot = await reqJson(`${ctl.url}/v1/auth/bootstrap`, "POST", {
      username: "owner",
      password: "super-strong-password",
    });
    assert.equal(boot.status, 201);
    const loginRes = await fetch(`${ctl.url}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "super-strong-password" }),
    });
    const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const client = createThermiteClient({ baseUrl: ctl.url, headers: { cookie } });
    const ownerTok = await client.call("tokens.create", {
      label: "owner-seam",
      principalKind: "owner_session",
      profile: "owner",
    });
    const authHdr = { authorization: `Bearer ${ownerTok.token}` };

    // 1. REST without header -> falsy
    const restNoHdr = await reqJson(`${ctl.url}/v1/seam/echo`, "POST", {}, authHdr);
    assert.equal(restNoHdr.status, 200);
    assert.equal(restNoHdr.body.viaWebPairing, false);
    assert.equal(restNoHdr.body.ctxFlag, false);
    const restAdminOk = await reqJson(`${ctl.url}/v1/seam/admin`, "POST", {}, authHdr);
    assert.equal(restAdminOk.status, 200);
    assert.equal(restAdminOk.body.ok, true);

    // 2. REST with whitespace-only header -> still falsy
    const restBlank = await reqJson(
      `${ctl.url}/v1/seam/echo`,
      "POST",
      {},
      {
        ...authHdr,
        "x-thermite-web-pairing": "   ",
      },
    );
    assert.equal(restBlank.status, 200);
    assert.equal(restBlank.body.viaWebPairing, false);

    // 3. REST with x-thermite-web-pairing: 1 -> viaWebPairing === true, admin blocked 403
    const restWp = await reqJson(
      `${ctl.url}/v1/seam/echo`,
      "POST",
      {},
      {
        ...authHdr,
        "x-thermite-web-pairing": "1",
      },
    );
    assert.equal(restWp.status, 200);
    assert.equal(restWp.body.viaWebPairing, true);
    assert.equal(restWp.body.ctxFlag, true);
    const restAdminBlocked = await reqJson(
      `${ctl.url}/v1/seam/admin`,
      "POST",
      {},
      {
        ...authHdr,
        "x-thermite-web-pairing": "1",
      },
    );
    assert.equal(restAdminBlocked.status, 403);
    assert.equal((restAdminBlocked.body.error as { code?: string })?.code, "FORBIDDEN");

    // 4. POST /mcp without header -> falsy
    const mcpCall = (name: string, extraHdr: Record<string, string> = {}) =>
      reqJson(
        `${ctl.url}/mcp`,
        "POST",
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } },
        { ...authHdr, ...extraHdr },
      );

    const mcpNoHdr = await mcpCall("seam_echo");
    assert.equal(mcpNoHdr.status, 200);
    const mcpNoHdrText = (mcpNoHdr.body.result as { content: [{ text: string }] }).content[0].text;
    assert.deepEqual(JSON.parse(mcpNoHdrText), {
      viaWebPairing: false,
      ctxFlag: false,
      principalId: `token:${ownerTok.grant.id}`,
    });
    const mcpAdminOk = await mcpCall("seam_admin");
    assert.equal(mcpAdminOk.status, 200);
    assert.equal(mcpAdminOk.body.error, undefined);

    // 5. POST /mcp with x-thermite-web-pairing: 1 -> viaWebPairing === true, admin blocked -32003 FORBIDDEN
    const mcpWp = await mcpCall("seam_echo", { "x-thermite-web-pairing": "1" });
    assert.equal(mcpWp.status, 200);
    const mcpWpText = (mcpWp.body.result as { content: [{ text: string }] }).content[0].text;
    assert.deepEqual(JSON.parse(mcpWpText), {
      viaWebPairing: true,
      ctxFlag: true,
      principalId: `token:${ownerTok.grant.id}`,
    });
    const mcpAdminBlocked = await mcpCall("seam_admin", { "x-thermite-web-pairing": "1" });
    assert.equal(mcpAdminBlocked.status, 200);
    const mcpErr = mcpAdminBlocked.body.error as { code: number; data?: { code?: string } };
    assert.equal(mcpErr.code, -32003);
    assert.equal(mcpErr.data?.code, "FORBIDDEN");

    // 6. Internal run_worker & run_advisor callers still get 403 FORBIDDEN on both REST and POST /mcp
    for (const role of ["run_worker", "run_advisor"] as const) {
      const restInt = await reqJson(
        `${ctl.url}/v1/seam/echo`,
        "POST",
        {},
        {
          ...authHdr,
          "x-thermite-internal-role": role,
        },
      );
      assert.equal(restInt.status, 403);
      assert.equal((restInt.body.error as { code?: string })?.code, "FORBIDDEN");

      const mcpInt = await mcpCall("seam_echo", { "x-thermite-internal-role": role });
      assert.equal(mcpInt.status, 403);
      const err = mcpInt.body.error as { code: number; data?: { code?: string } };
      assert.equal(err.code, -32003);
      assert.equal(err.data?.code, "FORBIDDEN");
    }
  } finally {
    await ctl.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("plugins.list surfaces optional uiEntry for enabled plugins and omits it when disabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-p2p-uientry-"));
  const sql = await createTestPgSql();
  const bus = createTestBus();

  let doorRef: Awaited<ReturnType<typeof createControlServer>>["door"] | null = null;
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async (name, input, grant) => {
      if (!doorRef) throw new Error("door not ready");
      return doorRef.execute(name, input, {
        principalId: "plugin:ui-seam-demo",
        grant,
        nowMs: Date.now(),
      });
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
    noAuthLoopback: false,
  });
  doorRef = ctl.door;

  try {
    await pluginHost.load({
      manifest: {
        name: "ui-seam-demo",
        version: "1.2.3",
        description: "Demo browser UI plugin.",
        license: "Apache-2.0",
        extensions: {
          "com.usethermite": {
            minThermite: "1.0.0",
            uiSlots: ["setup.section", "compute.add_machine"],
            uiEntry: "/v1/plugins/ui-seam-demo/ui.js",
          },
        },
      },
      setup(t) {
        t.route(
          "GET",
          "/ui.js",
          () => ({
            status: 200,
            headers: { "content-type": "text/javascript; charset=utf-8" },
            body: "export const loaded = true;\n",
          }),
          { auth: "public" },
        );
      },
    });
    await pluginHost.load({
      manifest: {
        name: "no-ui-seam",
        version: "1.0.0",
        description: "Route-only plugin with no uiEntry.",
        license: "Apache-2.0",
        extensions: { "com.usethermite": { minThermite: "1.0.0" } },
      },
      setup(t) {
        t.route("GET", "/ping", () => ({ status: 200, body: { ok: true } }), { auth: "public" });
      },
    });

    const boot = await reqJson(`${ctl.url}/v1/auth/bootstrap`, "POST", {
      username: "owner",
      password: "super-strong-password",
    });
    assert.equal(boot.status, 201);
    const loginRes = await fetch(`${ctl.url}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "super-strong-password" }),
    });
    const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const client = createThermiteClient({ baseUrl: ctl.url, headers: { cookie } });

    // 1. Loaded plugin declaring uiEntry + route appears in plugins.list even without DB row.
    const list1 = await client.call("plugins.list", {});
    assert.equal(list1.plugins.length, 1);
    assert.equal(list1.plugins[0]?.name, "ui-seam-demo");
    assert.equal(list1.plugins[0]?.version, "1.2.3");
    assert.equal(list1.plugins[0]?.description, "Demo browser UI plugin.");
    assert.equal(list1.plugins[0]?.enabled, true);
    assert.equal(list1.plugins[0]?.uiEntry, "/v1/plugins/ui-seam-demo/ui.js?v=1.2.3");
    const uiRes = await fetch(`${ctl.url}/v1/plugins/ui-seam-demo/ui.js`);
    assert.equal(uiRes.status, 200);
    assert.match(await uiRes.text(), /loaded = true/);

    // 2. Matching enabled DB row enriches with uiEntry without duplicating the entry.
    await sql`INSERT INTO thermite_plugins (name,version,description,source,enabled) VALUES ('ui-seam-demo','1.2.3','Demo browser UI plugin.','local',TRUE)`;
    const list2 = await client.call("plugins.list", {});
    assert.equal(list2.plugins.length, 1);
    assert.equal(list2.plugins[0]?.uiEntry, "/v1/plugins/ui-seam-demo/ui.js?v=1.2.3");

    // 3. Disabling the plugin in thermite_plugins omits uiEntry so App.tsx will not load it.
    await sql`UPDATE thermite_plugins SET enabled=FALSE WHERE name='ui-seam-demo'`;
    const list3 = await client.call("plugins.list", {});
    assert.equal(list3.plugins.length, 1);
    assert.equal(list3.plugins[0]?.enabled, false);
    assert.equal("uiEntry" in (list3.plugins[0] ?? {}), false);
  } finally {
    await ctl.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});
