import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createUser } from "@nats-io/nkeys";
import { createThermiteClient } from "@thermite/core/client";
import {
  canAdmitJobOnMachine,
  type ExternalMachineLease,
  type MachineState,
  type ResourceLease,
  WHOLE_GPU_MILLI_SHARE,
} from "@thermite/core/machine";
import { createPluginHost, type HarnessPlugin, type SockReq } from "@thermite/core/plugin";
import { WebSocket } from "ws";
import {
  bootControlRuntime,
  createCampaignEngine,
  createControlRecord,
  createControlServer,
  createInMemoryNotebookBus,
  createNotebookFrameReassembler,
  createWallToolsPlugin,
  createWorktreeManager,
  type JobRunResult,
  matchPath,
  migrateControlDb,
  NOTEBOOK_MAX_FRAME_BYTES,
  type NotebookCtrlCommand,
  type NotebookIoEnvelope,
  registerDefaultJudge,
  STATISTICAL_JUDGE_ID,
  splitNotebookWireFrames,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function openWs(
  url: string,
  opts?: { headers?: Record<string, string>; protocols?: string | string[] },
): Promise<
  { ok: true; ws: WebSocket; protocol: string } | { ok: false; statusCode: number; error?: string }
> {
  return new Promise((resolve) => {
    const ws = opts?.protocols
      ? new WebSocket(url, opts.protocols, { headers: opts.headers })
      : new WebSocket(url, { headers: opts?.headers });
    let settled = false;
    ws.once("open", () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, ws, protocol: ws.protocol });
    });
    ws.once("unexpected-response", (_req, res) => {
      if (settled) return;
      settled = true;
      res.resume();
      resolve({ ok: false, statusCode: res.statusCode ?? 0 });
    });
    ws.once("error", (err) => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, statusCode: 0, error: err.message });
    });
  });
}

test("matchPath supports decoded :param and *path wildcard segments", () => {
  assert.deepEqual(
    matchPath(
      "/v1/plugins/notebooks/jupyter-api/api/contents/*path",
      "/v1/plugins/notebooks/jupyter-api/api/contents/dir/my%20nb.ipynb",
    ),
    { path: "dir/my nb.ipynb" },
  );
  assert.deepEqual(
    matchPath(
      "/v1/plugins/notebooks/jupyter-ui/static/*path",
      "/v1/plugins/notebooks/jupyter-ui/static/chunks/main.js",
    ),
    { path: "chunks/main.js" },
  );
  // *path requires at least 1 segment so /api/contents matches its exact route rather than wildcard
  assert.equal(
    matchPath(
      "/v1/plugins/notebooks/jupyter-api/api/contents/*path",
      "/v1/plugins/notebooks/jupyter-api/api/contents",
    ),
    null,
  );
  assert.throws(
    () =>
      matchPath(
        "/v1/plugins/notebooks/jupyter-api/api/contents/*path",
        "/v1/plugins/notebooks/jupyter-api/api/contents/%ZZ",
      ),
    /Malformed URI encoding/,
  );
});

test("rest.ts plugin routes populate RouteReq.{params,grant}, wildcard *path, scoped grants, and opt-in acceptJupyterToken", async () => {
  const sql = await createTestPgSql();
  await migrateControlDb(sql);

  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });

  await pluginHost.load({
    manifest: {
      name: "nb-seam",
      version: "1.0.0",
      description: "Notebook REST seam test plugin",
      license: "Apache-2.0",
      extensions: { "com.usethermite": { minThermite: "1.0.0" } },
    },
    setup(t) {
      t.route(
        "GET",
        "/jupyter-api/api/contents",
        (req) => ({
          status: 200,
          body: {
            route: "exact",
            params: req.params ?? null,
            grantId: req.grant?.id ?? null,
            scope: req.grant?.scope ?? null,
            authMethod: req.auth?.authMethod ?? null,
          },
        }),
        {
          auth: { capability: "nb-seam:read" },
          acceptJupyterToken: true,
          deferScopeToHandler: true,
        },
      );
      t.route(
        "GET",
        "/jupyter-api/api/contents/*path",
        (req) => ({
          status: 200,
          body: {
            route: "wildcard",
            params: req.params ?? null,
            grantId: req.grant?.id ?? null,
            scope: req.grant?.scope ?? null,
            authMethod: req.auth?.authMethod ?? null,
          },
        }),
        {
          auth: { capability: "nb-seam:read" },
          acceptJupyterToken: true,
          deferScopeToHandler: true,
        },
      );
      t.route(
        "GET",
        "/jupyter-ui/static/*path",
        (req) => ({
          status: 200,
          body: { params: req.params ?? null },
        }),
        { auth: "public" },
      );
      t.route(
        "GET",
        "/regular/:itemId",
        (req) => ({
          status: 200,
          body: {
            params: req.params ?? null,
            grantId: req.grant?.id ?? null,
          },
        }),
        { auth: { capability: "nb-seam:read" } },
      );
      t.route("GET", "/owner-jup", () => ({ status: 200, body: { ok: true } }), {
        auth: "owner",
        acceptJupyterToken: true,
      });
    },
  });

  const ctl = await createControlServer({ sql, pluginHost, port: 0, noAuthLoopback: false });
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

    const unscopedTok = await ownerClient.call("tokens.create", {
      label: "nb-unscoped-reader",
      principalKind: "operator_token",
      capabilities: ["nb-seam:read"],
    });
    const scopedTok = await ownerClient.call("tokens.create", {
      label: "nb-scoped-reader",
      principalKind: "operator_token",
      capabilities: ["nb-seam:read"],
      scope: { runIds: ["run_alpha"] },
    });
    const colOnlyTok = await ownerClient.call("tokens.create", {
      label: "col-only-reader",
      principalKind: "operator_token",
      capabilities: ["nb-seam:read"],
      scope: { collectionIds: ["col_1"] },
    });
    const revokedTok = await ownerClient.call("tokens.create", {
      label: "nb-revoked",
      principalKind: "operator_token",
      capabilities: ["nb-seam:read"],
    });
    await ownerClient.call("tokens.revoke", { grantId: revokedTok.grant.id });
    const ownerBearerTok = await ownerClient.call("tokens.create", {
      label: "owner-bearer",
      principalKind: "operator_token",
      profile: "owner",
    });

    // 1. Exact route wins over *path, and Authorization: token <tok> works when acceptJupyterToken: true
    const exactRes = await fetch(`${ctl.url}/v1/plugins/nb-seam/jupyter-api/api/contents`, {
      headers: { authorization: `token ${scopedTok.token}` },
    });
    assert.equal(exactRes.status, 200);
    const exactBody = (await exactRes.json()) as Record<string, unknown>;
    assert.equal(exactBody.route, "exact");
    assert.equal(exactBody.grantId, scopedTok.grant.id);
    assert.deepEqual(exactBody.scope, { runIds: ["run_alpha"] });
    assert.equal(exactBody.authMethod, "bearer");

    // 2. Wildcard *path populates decoded params.path + forwards grant via ?token= (even with unrelated _xsrf cookie!)
    const wildRes = await fetch(
      `${ctl.url}/v1/plugins/nb-seam/jupyter-api/api/contents/sub/exp%2001.ipynb?token=${encodeURIComponent(scopedTok.token)}`,
      { headers: { cookie: "_xsrf=abc123" } },
    );
    assert.equal(wildRes.status, 200);
    const wildBody = (await wildRes.json()) as Record<string, unknown>;
    assert.equal(wildBody.route, "wildcard");
    assert.deepEqual(wildBody.params, { path: "sub/exp 01.ipynb" });
    assert.equal(wildBody.grantId, scopedTok.grant.id);
    assert.deepEqual(wildBody.scope, { runIds: ["run_alpha"] });

    // 3. Public static wildcard populates decoded params.path without auth
    const staticRes = await fetch(
      `${ctl.url}/v1/plugins/nb-seam/jupyter-ui/static/fonts/inter%20regular.woff2`,
    );
    assert.equal(staticRes.status, 200);
    assert.deepEqual(await staticRes.json(), { params: { path: "fonts/inter regular.woff2" } });

    // 4. Collection-only scoped grant is STILL blocked on non-KB plugin route
    const colRes = await fetch(`${ctl.url}/v1/plugins/nb-seam/jupyter-api/api/contents`, {
      headers: { authorization: `token ${colOnlyTok.token}` },
    });
    assert.equal(colRes.status, 403);

    // 5. Revoked token rejected via ?token= and Authorization: token
    assert.equal(
      (
        await fetch(
          `${ctl.url}/v1/plugins/nb-seam/jupyter-api/api/contents?token=${encodeURIComponent(revokedTok.token)}`,
        )
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/plugins/nb-seam/jupyter-api/api/contents`, {
          headers: { authorization: `token ${revokedTok.token}` },
        })
      ).status,
      401,
    );

    // 6. Regular route WITHOUT acceptJupyterToken / deferScopeToHandler MUST:
    //    - reject ?token= and Authorization: token (401)
    //    - fail closed (403) for runIds-scoped grants (even with valid Bearer + matching capability!)
    //    - accept unscoped Bearer tokens (200)
    assert.equal(
      (
        await fetch(
          `${ctl.url}/v1/plugins/nb-seam/regular/item%207?token=${encodeURIComponent(unscopedTok.token)}`,
        )
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/plugins/nb-seam/regular/item%207`, {
          headers: { authorization: `token ${unscopedTok.token}` },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/plugins/nb-seam/regular/item%207`, {
          headers: { authorization: `Bearer ${scopedTok.token}` },
        })
      ).status,
      403,
      "runIds-scoped token must fail closed (403) on plugin route without deferScopeToHandler: true",
    );
    const bearerReg = await fetch(`${ctl.url}/v1/plugins/nb-seam/regular/item%207`, {
      headers: { authorization: `Bearer ${unscopedTok.token}` },
    });
    assert.equal(bearerReg.status, 200);
    assert.deepEqual(await bearerReg.json(), {
      params: { itemId: "item 7" },
      grantId: unscopedTok.grant.id,
    });

    // 7. Internal run_worker and run_advisor are strictly 403 even with valid Jupyter token
    for (const role of ["run_worker", "run_advisor"]) {
      const r1 = await fetch(
        `${ctl.url}/v1/plugins/nb-seam/jupyter-api/api/contents?token=${encodeURIComponent(scopedTok.token)}`,
        { headers: { "x-thermite-internal-role": role } },
      );
      assert.equal(r1.status, 403, `${role} must be blocked on ?token=`);
      const r2 = await fetch(`${ctl.url}/v1/plugins/nb-seam/jupyter-api/api/contents`, {
        headers: {
          authorization: `token ${scopedTok.token}`,
          "x-thermite-internal-role": role,
        },
      });
      assert.equal(r2.status, 403, `${role} must be blocked on Authorization: token`);
    }

    // 8. Owner-only route still blocks Bearer/Jupyter tokens even if acceptJupyterToken is set
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/plugins/nb-seam/owner-jup`, {
          headers: { authorization: `token ${ownerBearerTok.token}` },
        })
      ).status,
      403,
    );
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("attachPluginWs negotiates v1.kernel.websocket.jupyter.org, enforces maxPayload + Origin + Jupyter token + SockReq.hasCapability + thermite_audit", async () => {
  const sql = await createTestPgSql();
  await migrateControlDb(sql);

  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });

  await pluginHost.load({
    manifest: {
      name: "notebooks",
      version: "1.0.0",
      description: "Notebook WS seam test plugin",
      license: "Apache-2.0",
      extensions: { "com.usethermite": { minThermite: "1.0.0" } },
    },
    setup(t) {
      t.socket(
        "/jupyter-api/api/kernels/:kernelId/channels",
        (sock, req: SockReq) => {
          sock.onMessage((d) => {
            if (d instanceof Uint8Array) {
              sock.send(d);
            } else if (d === "info") {
              sock.send(
                JSON.stringify({
                  params: req.params ?? null,
                  query: req.query ?? null,
                  auth: req.auth ?? null,
                  grantId: req.grant?.id ?? null,
                  subprotocol: req.subprotocol ?? null,
                  canRead: req.hasCapability?.("notebooks:read") ?? null,
                  canExec: req.hasCapability?.("notebooks:execute") ?? null,
                }),
              );
            } else {
              sock.send(`echo:${d}`);
            }
          });
        },
        {
          auth: { capability: "notebooks:read" },
          acceptJupyterToken: true,
          deferScopeToHandler: true,
          subprotocols: ["v1.kernel.websocket.jupyter.org"],
        },
      );
      t.socket(
        "/ws-small",
        (sock) => {
          sock.onMessage((d) => sock.send(d));
        },
        { auth: { capability: "notebooks:read" }, maxPayloadBytes: 1024 },
      );
      t.socket(
        "/ws-no-jup",
        (sock) => {
          sock.send("ok");
        },
        { auth: { capability: "notebooks:read" } },
      );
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
      label: "nb-viewer",
      principalKind: "operator_token",
      profile: "viewer",
    });
    const operatorTok = await ownerClient.call("tokens.create", {
      label: "nb-operator",
      principalKind: "operator_token",
      profile: "operator",
    });
    const delegateTok = await ownerClient.call("tokens.create", {
      label: "nb-delegate",
      principalKind: "delegated_agent",
      profile: "autonomous_delegate",
    });
    const scopedWsTok = await ownerClient.call("tokens.create", {
      label: "nb-scoped-ws",
      principalKind: "operator_token",
      profile: "operator",
      scope: { runIds: ["run_ws_1"] },
    });

    const readInfoJson = (ws: WebSocket) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        ws.once("message", (raw) => resolve(JSON.parse(String(raw)) as Record<string, unknown>));
        ws.once("error", reject);
        ws.send("info");
      });

    // 1. Subprotocol negotiation + VS Code Authorization: token (no Origin) + operator hasCapability
    const v1Conn = await openWs(
      `${wsBase}/v1/plugins/notebooks/jupyter-api/api/kernels/kern%201/channels?session_id=s_1`,
      {
        protocols: ["v1.kernel.websocket.jupyter.org"],
        headers: { authorization: `token ${operatorTok.token}` },
      },
    );
    assert.equal(v1Conn.ok, true);
    if (!v1Conn.ok) throw new Error("unreachable");
    assert.equal(v1Conn.protocol, "v1.kernel.websocket.jupyter.org");
    const v1Info = await readInfoJson(v1Conn.ws);
    assert.deepEqual(v1Info.params, { kernelId: "kern 1" });
    assert.deepEqual(v1Info.query, { session_id: "s_1" });
    assert.equal(v1Info.grantId, operatorTok.grant.id);
    assert.equal(v1Info.subprotocol, "v1.kernel.websocket.jupyter.org");
    assert.equal(v1Info.canRead, true);
    assert.equal(v1Info.canExec, true);
    // Verify binary frame round-trip on negotiated v1 socket
    const binReply = await new Promise<Buffer>((resolve, reject) => {
      v1Conn.ws.once("message", (raw, isBin) => {
        assert.equal(isBin, true);
        resolve(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
      });
      v1Conn.ws.once("error", reject);
      v1Conn.ws.send(Buffer.from([1, 2, 3, 4, 255]));
    });
    assert.deepEqual(binReply, Buffer.from([1, 2, 3, 4, 255]));
    v1Conn.ws.close();

    // 2. Plain JSON client (no subprotocol) with viewer ?token= connects cleanly and gets canExec=false!
    const plainConn = await openWs(
      `${wsBase}/v1/plugins/notebooks/jupyter-api/api/kernels/kern_2/channels?token=${encodeURIComponent(viewerTok.token)}`,
    );
    assert.equal(plainConn.ok, true);
    if (!plainConn.ok) throw new Error("unreachable");
    assert.equal(plainConn.protocol, "");
    const plainInfo = await readInfoJson(plainConn.ws);
    assert.equal(plainInfo.subprotocol, null);
    assert.equal(plainInfo.grantId, viewerTok.grant.id);
    assert.equal(plainInfo.canRead, true);
    assert.equal(plainInfo.canExec, false, "viewer must NOT have notebooks:execute");
    plainConn.ws.close();

    // 3. autonomous_delegate (`plugin:*`) gets canExec=true via hasCapability!
    const delConn = await openWs(
      `${wsBase}/v1/plugins/notebooks/jupyter-api/api/kernels/kern_3/channels`,
      { headers: { authorization: `Bearer ${delegateTok.token}` } },
    );
    assert.equal(delConn.ok, true);
    if (!delConn.ok) throw new Error("unreachable");
    const delInfo = await readInfoJson(delConn.ws);
    assert.equal(delInfo.canRead, true);
    assert.equal(delInfo.canExec, true);
    delConn.ws.close();

    // 4. Origin checks:
    //    - Cookie auth with same-origin Origin: ALLOWED
    const cookieOk = await openWs(
      `${wsBase}/v1/plugins/notebooks/jupyter-api/api/kernels/kern_4/channels`,
      { headers: { cookie: ownerCookie, origin: ctl.url } },
    );
    assert.equal(cookieOk.ok, true);
    if (cookieOk.ok) cookieOk.ws.close();

    //    - Cookie auth with cross-origin Origin: 403
    const cookieCross = await openWs(
      `${wsBase}/v1/plugins/notebooks/jupyter-api/api/kernels/kern_4/channels`,
      { headers: { cookie: ownerCookie, origin: "https://evil.example" } },
    );
    assert.equal(cookieCross.ok, false);
    if (!cookieCross.ok) assert.equal(cookieCross.statusCode, 403);

    //    - Cookie auth with missing Origin: 403 (browser CSWSH guard)
    const cookieNoOrigin = await openWs(
      `${wsBase}/v1/plugins/notebooks/jupyter-api/api/kernels/kern_4/channels`,
      { headers: { cookie: ownerCookie } },
    );
    assert.equal(cookieNoOrigin.ok, false);
    if (!cookieNoOrigin.ok) assert.equal(cookieNoOrigin.statusCode, 403);

    //    - Token auth with cross-origin Origin: 403
    const tokCross = await openWs(
      `${wsBase}/v1/plugins/notebooks/jupyter-api/api/kernels/kern_4/channels`,
      { headers: { authorization: `token ${operatorTok.token}`, origin: "https://evil.example" } },
    );
    assert.equal(tokCross.ok, false);
    if (!tokCross.ok) assert.equal(tokCross.statusCode, 403);

    //    - Non-Jupyter WS rejects ?token= and Authorization: token, AND fails closed (403) for runIds-scoped Bearer token
    const noJupQuery = await openWs(
      `${wsBase}/v1/plugins/notebooks/ws-no-jup?token=${encodeURIComponent(operatorTok.token)}`,
    );
    assert.equal(noJupQuery.ok, false);
    if (!noJupQuery.ok) assert.equal(noJupQuery.statusCode, 401);
    const scopedNoDeferWs = await openWs(`${wsBase}/v1/plugins/notebooks/ws-no-jup`, {
      headers: { authorization: `Bearer ${scopedWsTok.token}` },
    });
    assert.equal(scopedNoDeferWs.ok, false);
    if (!scopedNoDeferWs.ok) assert.equal(scopedNoDeferWs.statusCode, 403);
    //    - WS with deferScopeToHandler: true admits runIds-scoped token so handler can enforce PolicyScope
    const scopedDeferWs = await openWs(
      `${wsBase}/v1/plugins/notebooks/jupyter-api/api/kernels/kern_scoped/channels`,
      { headers: { authorization: `Bearer ${scopedWsTok.token}` } },
    );
    assert.equal(scopedDeferWs.ok, true);
    if (scopedDeferWs.ok) scopedDeferWs.ws.close();

    //    - Internal run_worker rejected 403 even with valid token
    const workerWs = await openWs(
      `${wsBase}/v1/plugins/notebooks/jupyter-api/api/kernels/kern_4/channels`,
      {
        headers: {
          authorization: `token ${operatorTok.token}`,
          "x-thermite-internal-role": "run_worker",
        },
      },
    );
    assert.equal(workerWs.ok, false);
    if (!workerWs.ok) assert.equal(workerWs.statusCode, 403);

    // 5. maxPayload enforcement:
    //    - Default 2 MiB hard cap on channels WS closes with 1009 on > 2 MiB payload
    const bigConn = await openWs(
      `${wsBase}/v1/plugins/notebooks/jupyter-api/api/kernels/kern_big/channels`,
      { headers: { authorization: `Bearer ${operatorTok.token}` } },
    );
    assert.equal(bigConn.ok, true);
    if (!bigConn.ok) throw new Error("unreachable");
    await readInfoJson(bigConn.ws);
    const defaultCapCode = await new Promise<number>((resolve) => {
      bigConn.ws.once("close", (code) => resolve(code));
      bigConn.ws.once("error", () => {});
      bigConn.ws.send(Buffer.alloc(2 * 1024 * 1024 + 1024, 0x61));
    });
    assert.equal(defaultCapCode, 1009, "default 2 MiB maxPayload must close with 1009");

    //    - Custom maxPayloadBytes (1024) closes with 1009 on 2048 byte payload
    const smallConn = await openWs(`${wsBase}/v1/plugins/notebooks/ws-small`, {
      headers: { authorization: `Bearer ${operatorTok.token}` },
    });
    assert.equal(smallConn.ok, true);
    if (!smallConn.ok) throw new Error("unreachable");
    const customCapCode = await new Promise<number>((resolve) => {
      smallConn.ws.once("close", (code) => resolve(code));
      smallConn.ws.once("error", () => {});
      smallConn.ws.send(Buffer.alloc(2048, 0x62));
    });
    assert.equal(customCapCode, 1009, "custom maxPayloadBytes must close with 1009");

    // 6. thermite_audit records emitted for authenticated WS connections
    const audits = await sql<{
      action: string;
      capability: string;
      principal_id: string;
      grant_id: string;
      ok: boolean;
      scope: unknown;
    }>`SELECT action, capability, principal_id, grant_id, ok, scope FROM thermite_audit WHERE action = 'plugin.socket.notebooks' ORDER BY id ASC`;
    assert.ok(audits.length >= 4, `expected >= 4 WS audit rows, got ${audits.length}`);
    assert.ok(
      audits.some((a) => {
        const sc = (typeof a.scope === "string" ? JSON.parse(a.scope) : a.scope) as Record<
          string,
          unknown
        >;
        return (
          a.grant_id === operatorTok.grant.id &&
          a.capability === "notebooks:read" &&
          a.ok === true &&
          sc.subprotocol === "v1.kernel.websocket.jupyter.org"
        );
      }),
      "thermite_audit must record authenticated WS connection with negotiated subprotocol",
    );
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("ControlBus.notebookBus chunks >512 KiB frames with SHA-256 verification, out-of-order reassembly, and 15s stale eviction", async () => {
  let nowMs = 1_000_000;
  const wireFrames: Array<{ subject: string; bytes: number }> = [];
  const drops: string[] = [];
  const nb = createInMemoryNotebookBus({
    now: () => nowMs,
    onWireFrame: (subject, raw) => wireFrames.push({ subject, bytes: raw.byteLength }),
    onDrop: (reason) => drops.push(reason),
  });

  try {
    const receivedIn: NotebookIoEnvelope[] = [];
    nb.registerRunner("m1", {
      onCtrl: async (cmd: NotebookCtrlCommand) => ({
        reqId: cmd.reqId,
        ok: true,
        machineId: "m1",
        bootId: "boot_1",
        state: "idle",
      }),
      onIn: async (_sid, env) => {
        receivedIn.push(env);
      },
    });

    // 1. Ctrl command round-trip
    const reply = await nb.bus.sendCtrl("m1", {
      reqId: "req_1",
      type: "session.start",
      sessionId: "sess_1",
      notebookId: "nb_1",
      deviceIds: ["gpu0"],
      milliShare: 1000,
      networkMode: "none",
      workspaceMode: "persistent",
      idleTimeoutSec: 1800,
    });
    assert.equal(reply.ok, true);
    assert.equal(reply.reqId, "req_1");
    assert.equal(reply.bootId, "boot_1");

    // 2. >512 KiB outgoing display_data payload chunks under <=512 KiB and reassembles cleanly
    const receivedOut: NotebookIoEnvelope[] = [];
    const sub = await nb.bus.subscribeOut("m1", "sess_1", (env) => {
      receivedOut.push(env);
    });
    const bigPng = "A".repeat(1_400_000);
    const outEnv: NotebookIoEnvelope = {
      v: 1,
      kind: "jupyter",
      sessionId: "sess_1",
      channel: "iopub",
      header: { msg_id: "m_out", msg_type: "display_data" },
      parent_header: { msg_id: "m_in" },
      metadata: {},
      content: { data: { "image/png": bigPng }, metadata: {} },
    };
    wireFrames.length = 0;
    await nb.publishOut("m1", "sess_1", outEnv);
    assert.ok(wireFrames.length >= 4, `expected >= 4 chunked frames, got ${wireFrames.length}`);
    for (const wf of wireFrames) {
      assert.equal(wf.subject, "t.machine.m1.nb.sess_1.out");
      assert.ok(
        wf.bytes <= NOTEBOOK_MAX_FRAME_BYTES,
        `chunk frame (${wf.bytes} B) must stay <= ${NOTEBOOK_MAX_FRAME_BYTES} B`,
      );
    }
    assert.equal(receivedOut.length, 1);
    assert.deepEqual(receivedOut[0], outEnv);

    // 3. >512 KiB incoming execute_request payload chunks and reassembles cleanly
    const bigCode = `x = '${"B".repeat(900_000)}'`;
    const inEnv: NotebookIoEnvelope = {
      v: 1,
      kind: "jupyter",
      sessionId: "sess_1",
      channel: "shell",
      header: { msg_id: "m_in_big", msg_type: "execute_request" },
      parent_header: {},
      metadata: {},
      content: { code: bigCode },
    };
    wireFrames.length = 0;
    await nb.bus.sendIn("m1", "sess_1", inEnv);
    assert.ok(wireFrames.length >= 3, `expected >= 3 chunked in frames, got ${wireFrames.length}`);
    for (const wf of wireFrames) {
      assert.equal(wf.subject, "t.machine.m1.nb.sess_1.in");
      assert.ok(wf.bytes <= NOTEBOOK_MAX_FRAME_BYTES);
    }
    assert.equal(receivedIn.length, 1);
    assert.deepEqual(receivedIn[0], inEnv);

    // 4. Out-of-order chunks + corrupted SHA-256 + 15s stale transfer eviction
    const rawFrames = splitNotebookWireFrames(outEnv, { transferId: "tr_ooo" });
    assert.ok(rawFrames.length >= 3);
    const reordered = [...rawFrames].reverse();
    receivedOut.length = 0;
    for (const frame of reordered) await nb.publishRawOut("m1", "sess_1", frame);
    assert.equal(receivedOut.length, 1);
    assert.deepEqual(receivedOut[0], outEnv);

    // Corrupted SHA-256 dropped cleanly
    const badFrames = splitNotebookWireFrames(outEnv, { transferId: "tr_bad" });
    const firstChunk = JSON.parse(new TextDecoder().decode(badFrames[0])) as Record<
      string,
      unknown
    >;
    firstChunk.dataB64 = Buffer.from("CORRUPTED_DATA").toString("base64");
    badFrames[0] = new TextEncoder().encode(JSON.stringify(firstChunk));
    receivedOut.length = 0;
    drops.length = 0;
    for (const frame of badFrames) await nb.publishRawOut("m1", "sess_1", frame);
    assert.equal(receivedOut.length, 0);
    assert.ok(drops.includes("sha256_mismatch"));

    // Stale transfer eviction (> 15s)
    const staleReassembler = createNotebookFrameReassembler<NotebookIoEnvelope>({
      now: () => nowMs,
      onDrop: (r) => drops.push(r),
    });
    const partialFrames = splitNotebookWireFrames(outEnv, { transferId: "tr_stale" });
    const firstPartial = partialFrames[0];
    assert.ok(firstPartial);
    assert.equal(staleReassembler.push(firstPartial), null);
    assert.equal(staleReassembler.pendingTransfers(), 1);
    assert.ok(staleReassembler.bufferedBytes() > 0);
    nowMs += 16_000;
    assert.equal(staleReassembler.evictStale(), 1);
    assert.equal(staleReassembler.pendingTransfers(), 0);
    assert.equal(staleReassembler.bufferedBytes(), 0);

    sub.unsubscribe();
  } finally {
    nb.close();
  }
});

test("PluginHost external notebook GPU lease blocks exclusive Judge admission and surfaces in machines.get telemetry", async () => {
  const sql = await createTestPgSql();
  await migrateControlDb(sql);
  const bus = createTestBus();
  const record = await createControlRecord({ sql, bus });

  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });

  let activeLeases: ExternalMachineLease[] = [];
  await pluginHost.load({
    manifest: {
      name: "notebooks",
      version: "1.0.0",
      description: "Lease provider seam test",
      license: "Apache-2.0",
      extensions: { "com.usethermite": { minThermite: "1.0.0" } },
    },
    setup(t) {
      t.registerResourceLeaseProvider(() => activeLeases);
    },
  });

  const ctl = await createControlServer({
    sql,
    bus,
    record,
    pluginHost,
    skipMigrate: true,
    port: 0,
    noAuthLoopback: true,
  });

  try {
    const client = createThermiteClient({ baseUrl: ctl.url });
    const joinTok = await client.call("machines.token_create", { label: "gpu-node" });
    const runnerPub = createUser().getPublicKey();
    const enrollRes = await postJson(`${ctl.url}/v1/machines/enroll`, {
      token: joinTok.token,
      publicKey: runnerPub,
      name: "gpu-box-1",
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
      devices: [
        {
          id: "gpu0",
          kind: "cuda",
          name: "RTX 4090",
          memoryBytes: 24 * 1024 * 1024 * 1024,
          fractionalCapabilities: {
            supported: true,
            modes: ["mps_soft", "exclusive"],
            minMilliShare: 100,
          },
        },
      ],
    });
    assert.equal(enrollRes.status, 200);
    const { machineId } = (await enrollRes.json()) as { machineId: string };

    // Mark machine online + emit telemetry without runner-reported allocatedMilliShare so Control derives it
    await record.dispatch({
      type: "machine.heartbeat",
      machineId,
      devices: [{ id: "gpu0", drained: true }],
      activeJobs: [],
    });
    const st = record.getState();
    const enrolledMachine = st.machines[machineId];
    assert.ok(enrolledMachine);
    const machine: MachineState = {
      ...enrolledMachine,
      wallPassed: true,
      status: "online",
    };

    const exclusiveJudgeLease: ResourceLease = {
      deviceIds: ["gpu0"],
      gpuMilliShare: WHOLE_GPU_MILLI_SHARE,
      exclusive: true,
    };

    // Without notebook lease, exclusive Judge is admitted
    assert.equal(
      canAdmitJobOnMachine(
        st,
        machine,
        exclusiveJudgeLease,
        pluginHost.getExternalMachineLeases(machineId),
      ).ok,
      true,
    );

    // Activate fractional notebook GPU lease (500m on gpu0)
    activeLeases = [
      {
        leaseId: "nb:sess_gpu",
        machineId,
        resourceLease: {
          deviceIds: ["gpu0"],
          gpuMilliShare: 500,
          exclusive: false,
          isolationMode: "mps_soft",
        },
      },
    ];

    // Exclusive Hill-Climb Judge MUST be blocked while notebook holds 500m on gpu0
    const blocked = canAdmitJobOnMachine(
      st,
      machine,
      exclusiveJudgeLease,
      pluginHost.getExternalMachineLeases(machineId),
    );
    assert.equal(blocked.ok, false);
    assert.match(blocked.reason ?? "", /device_busy_for_exclusive_lease:gpu0/);

    // machines.get telemetry MUST reflect the external notebook GPU lease via deriveDeviceLeaseSummary
    const mGet = await client.call("machines.get", { machineId });
    const gpu0Tel = mGet.telemetry?.find((t) => t.id === "gpu0");
    assert.equal(gpu0Tel?.allocatedMilliShare, 500);
    assert.equal(gpu0Tel?.activeSlots, 1);

    // Releasing the notebook lease restores exclusive Judge admission immediately
    activeLeases = [];
    assert.equal(
      canAdmitJobOnMachine(
        st,
        machine,
        exclusiveJudgeLease,
        pluginHost.getExternalMachineLeases(machineId),
      ).ok,
      true,
    );
  } finally {
    await ctl.close();
    await bus.close();
    await sql.end();
  }
});

test("corePluginSlugs treats notebooks as a protected core plugin (cannot disable or uninstall)", async () => {
  const sql = await createTestPgSql();
  await migrateControlDb(sql);
  const ctl = await createControlServer({ sql, skipMigrate: true, port: 0, noAuthLoopback: true });
  try {
    const client = createThermiteClient({ baseUrl: ctl.url });
    await assert.rejects(
      () => client.call("plugins.set_enabled", { name: "notebooks", enabled: false }),
      /required by Thermite and cannot be disabled/,
    );
    await assert.rejects(
      () => client.call("plugins.uninstall", { pluginName: "notebooks" }),
      /required by Thermite and cannot be uninstalled/,
    );
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("scheduler.ts blocks exclusive Judge dispatch while PluginHost reports an active notebook GPU lease and dispatches once released", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-nb-sched-"));
  const sql = await createTestPgSql();
  await migrateControlDb(sql);
  const bus = createTestBus();
  const record = await createControlRecord({ sql, bus });
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });
  const cal = await registerDefaultJudge(pluginHost, {
    aaBlocks: [
      { a1: [10, 10.1], a2: [10.05, 9.95] },
      { a1: [10.02, 9.98], a2: [10.01, 9.99] },
      { a1: [10.04, 9.96], a2: [10.03, 9.97] },
      { a1: [10.01, 9.99], a2: [10.02, 9.98] },
    ],
  });
  assert.equal(cal.ok, true, `judge calibration must pass: ${cal.detail ?? ""}`);

  let activeLeases: ExternalMachineLease[] = [
    {
      leaseId: "nb:sess_live",
      machineId: "m-gpu",
      resourceLease: {
        deviceIds: ["gpu0"],
        gpuMilliShare: 500,
        exclusive: false,
        isolationMode: "mps_soft",
      },
    },
  ];
  await pluginHost.load({
    manifest: {
      name: "notebooks",
      version: "1.0.0",
      description: "Scheduler external lease seam test",
      license: "Apache-2.0",
      extensions: { "com.usethermite": { minThermite: "1.0.0" } },
    },
    setup(t) {
      t.registerResourceLeaseProvider(() => activeLeases);
    },
  });

  const dummyHarness: HarnessPlugin = {
    id: "dummy-harness",
    name: "Dummy Harness",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "none",
      durableResume: false,
      interactiveTerminal: false,
      compactionControl: "native_only",
      supportsResearch: false,
    },
    supportsAuth: () => true,
    async openSession() {
      throw new Error("unexpected openSession");
    },
  };
  let runJobCalls = 0;
  const engine = createCampaignEngine({
    record,
    pluginHost,
    harness: dummyHarness,
    wall: createWallToolsPlugin(),
    worktrees: createWorktreeManager({
      mirrorsDir: join(dir, "mirrors"),
      worktreesDir: join(dir, "wt"),
    }),
    scratchRoot: join(dir, "scratch"),
    modelConfig: {
      model: { id: "test-model", contextWindow: 8192 },
      provider: {
        id: "test-provider",
        authKind: "api_key",
        apiShape: "openai_chat",
      },
      credentials: async () => ({ apiKey: "test-key" }),
    },
    runJob: async (): Promise<JobRunResult> => {
      runJobCalls += 1;
      return {
        outcome: "ok",
        passed: true,
        stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
      };
    },
    onAdvisor: async () => ({ finding: { kind: "note", summary: "ok" } }),
  });

  try {
    await engine.dispatch({
      type: "machine.enrolled",
      machineId: "m-gpu",
      devices: [
        {
          id: "gpu0",
          kind: "cuda",
          name: "RTX 4090",
          memoryBytes: 24 * 1024 * 1024 * 1024,
          fractionalCapabilities: {
            supported: true,
            modes: ["mps_soft", "exclusive"],
            minMilliShare: 100,
          },
        },
      ],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    });
    await engine.dispatch({
      type: "machine.wall_checked",
      machineId: "m-gpu",
      passed: true,
      proofDigest: "a".repeat(64),
    });
    await engine.dispatch({
      type: "machine.heartbeat",
      machineId: "m-gpu",
      devices: [{ id: "gpu0", drained: true }],
      activeJobs: [],
    });
    await engine.dispatch({
      type: "run.created",
      runId: "run_nb_guard",
      campaignId: "cmp_nb_guard",
      mode: "goal",
      config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
    });
    await engine.dispatch({
      type: "attempt.submitted",
      runId: "run_nb_guard",
      attemptId: "att_1",
      laneId: "lane-1",
      commitRef: "a".repeat(40),
      summary: "candidate",
    });

    const jobPromise = engine.executeRejudgeJob({
      runId: "run_nb_guard",
      attemptId: "att_1",
      machineId: "m-gpu",
      reason: "verify",
      snapshotDir: dir,
      judgeId: STATISTICAL_JUDGE_ID,
      goals: [{ id: "g1", run: "true" }],
      job: {
        jobId: "rejudge_nb_1",
        runId: "run_nb_guard",
        attemptId: "att_1",
        laneId: "lane-1",
        kind: "experiment",
        deviceIds: ["gpu0"],
        deadlineAt: Date.now() + 60_000,
        resourceLease: {
          deviceIds: ["gpu0"],
          gpuMilliShare: WHOLE_GPU_MILLI_SHARE,
          exclusive: true,
        },
      },
    });

    // Give scheduler > 2 poll ticks (75ms each) while notebook lease is active — MUST stay blocked!
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(
      runJobCalls,
      0,
      "exclusive Judge must remain blocked while active notebook GPU lease is held",
    );

    // Release notebook lease -> scheduler must immediately admit & run Judge!
    activeLeases = [];
    await jobPromise;
    assert.equal(runJobCalls, 1, "exclusive Judge must run immediately after notebook lease frees");
  } finally {
    await bus.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("bootControlRuntime seeds and loads bundled core notebooks plugin with injected Control handles", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "thermite-nb-boot-"));
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const rt = await bootControlRuntime({
    dataDir,
    sql,
    bus,
    port: 0,
    noAuthLoopback: true,
    connectRetries: 1,
    retryDelayMs: 10,
    enablePlugins: [],
  });
  try {
    const client = createThermiteClient({ baseUrl: rt.url });
    const loaded = rt.pluginHost.getPlugin("notebooks");
    assert.ok(loaded, "bundled core notebooks plugin must auto-load on boot");
    assert.equal(loaded.name, "notebooks");

    const listed = await client.call("plugins.list", {});
    const nbEntry = listed.plugins.find((p) => p.name === "notebooks");
    assert.ok(nbEntry, "plugins.list must include notebooks");
    assert.equal(nbEntry.core, true);
    assert.equal(nbEntry.bundled, true);
    assert.equal(nbEntry.enabled, true);

    assert.ok(
      rt.server.door.getAction("notebooks.list"),
      "notebooks.list action must be registered on Door",
    );
    await assert.rejects(
      () => client.call("plugins.set_enabled", { name: "notebooks", enabled: false }),
      /required by Thermite and cannot be disabled/,
    );
    await assert.rejects(
      () => client.call("plugins.uninstall", { pluginName: "notebooks" }),
      /required by Thermite and cannot be uninstalled/,
    );
  } finally {
    await rt.close();
    await bus.close();
    await sql.end();
    await rm(dataDir, { recursive: true, force: true });
  }
});
