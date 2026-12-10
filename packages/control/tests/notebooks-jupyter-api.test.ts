import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createDoorExecutor } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import { type ControlState, createInitialState, type MachineState } from "@thermite/core/machine";
import { createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import { WebSocket } from "ws";
import {
  bootstrapOwner,
  createGrantToken,
  loginOwner,
  SESSION_COOKIE_NAME,
} from "../src/auth/index.ts";
import {
  type ControlBus,
  createInMemoryNotebookBus,
  type NotebookCtrlCommand,
  type NotebookCtrlReply,
  type NotebookIoEnvelope,
  type NotebookJupyterFrame,
} from "../src/bus/control-bus.ts";
import {
  createNotebooksPlugin,
  decodeJupyterWsFrame,
  decodeJupyterWsV1,
  encodeJupyterWsFrame,
  encodeJupyterWsV1,
  JUPYTER_WS_V1_SUBPROTOCOL,
  type JupyterWireMessage,
  loadJupyterUiManifest,
  type NotebooksProvidedApi,
} from "../src/plugins/notebooks/src/index.ts";
import { migrateControlDb } from "../src/record/migrations.ts";
import { createPluginSql } from "../src/record/pg.ts";
import { createControlServer } from "../src/server.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

function makeMachine(overrides: Partial<MachineState> & { machineId: string }): MachineState {
  return {
    status: "online",
    degraded: false,
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    wallPassed: true,
    devices: [{ id: "cuda:0", kind: "cuda", name: "RTX 4090 24GB" }],
    telemetry: [],
    activeJobs: [],
    infraCrashStreak: 0,
    enrolledAt: 1_700_000_000_000,
    bootId: "boot-1",
    runtimeCapabilities: { notebooksSupported: true, allowNotebookEgress: false },
    ...overrides,
  };
}

function openWs(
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

function waitForMessages(
  ws: WebSocket,
  predicate: (msgs: JupyterWireMessage[]) => boolean,
  subprotocol: string | undefined,
  timeoutMs = 5_000,
): Promise<JupyterWireMessage[]> {
  return new Promise((resolve, reject) => {
    const collected: JupyterWireMessage[] = [];
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error(`Timed out waiting for WS messages (got ${collected.length})`));
    }, timeoutMs);
    timer.unref?.();
    const onMsg = (data: Buffer | string, isBinary: boolean) => {
      const raw = isBinary
        ? new Uint8Array(Buffer.isBuffer(data) ? data : Buffer.from(data))
        : typeof data === "string"
          ? data
          : data.toString("utf8");
      const msg = decodeJupyterWsFrame(raw, subprotocol);
      collected.push(msg);
      if (predicate(collected)) {
        clearTimeout(timer);
        ws.off("message", onMsg);
        resolve(collected);
      }
    };
    ws.on("message", onMsg);
  });
}

describe("Jupyter WS v1 binary codec", () => {
  test("round-trips v1.kernel.websocket.jupyter.org binary frames with 0, 1, and 3 binary buffers", () => {
    for (const bufCount of [0, 1, 3]) {
      const buffers = Array.from({ length: bufCount }, (_, idx) => {
        const b = new Uint8Array(16 + idx * 7);
        for (let i = 0; i < b.length; i += 1) b[i] = (idx * 37 + i) & 0xff;
        return b;
      });
      const orig: JupyterWireMessage = {
        channel: "iopub",
        header: {
          msg_id: `msg-${bufCount}`,
          msg_type: "comm_msg",
          username: "thermite",
          session: "nbs_1",
          version: "5.3",
        },
        parent_header: { msg_id: "parent-1" },
        metadata: { widget: true },
        content: { comm_id: "c1", data: { state: { value: bufCount } } },
        ...(buffers.length > 0 ? { buffers } : {}),
      };

      const encoded = encodeJupyterWsV1(orig);
      const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
      assert.equal(Number(view.getBigUint64(0, true)), 6 + bufCount);

      const decoded = decodeJupyterWsV1(encoded);
      assert.equal(decoded.channel, orig.channel);
      assert.deepEqual(decoded.header, orig.header);
      assert.deepEqual(decoded.parent_header, orig.parent_header);
      assert.deepEqual(decoded.metadata, orig.metadata);
      assert.deepEqual(decoded.content, orig.content);
      assert.equal(decoded.buffers?.length ?? 0, bufCount);
      for (let i = 0; i < bufCount; i += 1) {
        assert.deepEqual(decoded.buffers?.[i], buffers[i]);
      }
    }
  });

  test("rejects truncated and out-of-bounds v1 frames and round-trips legacy JSON & binary frames", () => {
    assert.throws(
      () => decodeJupyterWsV1(new Uint8Array([1, 2, 3])),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    const badCount = new Uint8Array(64);
    new DataView(badCount.buffer).setBigUint64(0, 3n, true);
    assert.throws(
      () => decodeJupyterWsV1(badCount),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    // Legacy JSON text round-trip
    const textMsg: JupyterWireMessage = {
      channel: "shell",
      header: { msg_id: "m1", msg_type: "execute_request" },
      parent_header: {},
      metadata: {},
      content: { code: "1 + 1" },
    };
    const encodedText = encodeJupyterWsFrame(textMsg);
    assert.equal(typeof encodedText, "string");
    const decodedText = decodeJupyterWsFrame(encodedText);
    assert.deepEqual(decodedText.content, { code: "1 + 1" });

    // Legacy binary round-trip with buffer
    const binMsg: JupyterWireMessage = {
      ...textMsg,
      buffers: [new Uint8Array([10, 20, 30, 40])],
    };
    const encodedBin = encodeJupyterWsFrame(binMsg);
    assert.ok(encodedBin instanceof Uint8Array);
    const decodedBin = decodeJupyterWsFrame(encodedBin);
    assert.deepEqual(decodedBin.buffers?.[0], new Uint8Array([10, 20, 30, 40]));
  });
});

describe("Standard Jupyter Server REST/WS API & Notebook 7 HTML Host", () => {
  async function startTestServer(opts?: {
    distDir?: string;
    extraMachines?: Record<string, MachineState>;
    machineNames?: Record<string, string>;
    onCtrlOverride?: (machineId: string, cmd: NotebookCtrlCommand) => NotebookCtrlReply | undefined;
  }) {
    const sql = await createTestPgSql();
    await migrateControlDb(sql);
    const pluginSql = await createPluginSql(sql, "notebooks");

    const state: ControlState = {
      ...createInitialState(),
      machines: {
        "gpu-box-1": makeMachine({
          machineId: "gpu-box-1",
          wallPlugin: "wall-container",
          devices: [{ id: "cuda:0", kind: "cuda", name: "RTX 4090 24GB" }],
        }),
        "mac-studio-1": makeMachine({
          machineId: "mac-studio-1",
          wallPlugin: "wall-host",
          devices: [{ id: "metal:0", kind: "metal", name: "M2 Ultra 192GB" }],
        }),
        "legacy-box": makeMachine({
          machineId: "legacy-box",
          runtimeCapabilities: { notebooksSupported: false },
        }),
        ...(opts?.extraMachines ?? {}),
      },
    };

    const inMemNb = createInMemoryNotebookBus();
    const runnerReceivedCtrl: NotebookCtrlCommand[] = [];
    const runnerReceivedIn: NotebookIoEnvelope[] = [];
    for (const mid of ["gpu-box-1", "mac-studio-1", ...Object.keys(opts?.extraMachines ?? {})]) {
      inMemNb.registerRunner(mid, {
        onCtrl: (cmd): NotebookCtrlReply => {
          runnerReceivedCtrl.push(cmd);
          const custom = opts?.onCtrlOverride?.(mid, cmd);
          if (custom) return custom;
          return {
            reqId: cmd.reqId,
            ok: true,
            machineId: mid,
            bootId: "boot-1",
            sessionId: "sessionId" in cmd ? cmd.sessionId : undefined,
            state: "idle",
          };
        },
        onIn: async (sessionId, env) => {
          runnerReceivedIn.push(env);
          if (env.kind !== "jupyter") return;
          const mt = String(env.header.msg_type ?? "");
          if (mt === "execute_request") {
            const emit = (frame: NotebookJupyterFrame) => inMemNb.publishOut(mid, sessionId, frame);
            await emit({
              v: 1,
              kind: "jupyter",
              sessionId,
              channel: "iopub",
              header: { msg_id: "st1", msg_type: "status", version: "5.3" },
              parent_header: env.header,
              metadata: {},
              content: { execution_state: "busy" },
            });
            await emit({
              v: 1,
              kind: "jupyter",
              sessionId,
              channel: "iopub",
              header: { msg_id: "out1", msg_type: "stream", version: "5.3" },
              parent_header: env.header,
              metadata: {},
              content: { name: "stdout", text: `ran:${String(env.content.code ?? "")}\n` },
              ...(env.buffersB64 ? { buffersB64: env.buffersB64 } : {}),
            });
            await emit({
              v: 1,
              kind: "jupyter",
              sessionId,
              channel: "shell",
              header: { msg_id: "rep1", msg_type: "execute_reply", version: "5.3" },
              parent_header: env.header,
              metadata: {},
              content: { status: "ok", execution_count: 1 },
            });
            await emit({
              v: 1,
              kind: "jupyter",
              sessionId,
              channel: "iopub",
              header: { msg_id: "st2", msg_type: "status", version: "5.3" },
              parent_header: env.header,
              metadata: {},
              content: { execution_state: "idle" },
            });
          }
        },
      });
    }

    const door = createDoorExecutor({
      handlers: {},
      installedPluginPrefixes: ["notebooks"],
    });
    const pluginHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: (name, input, grant) =>
        door.execute(name, input, { principalId: "plugin:notebooks", grant, nowMs: Date.now() }),
      registerPluginActions: (p, b) => door.registerPluginActions(p, b),
      unregisterPluginActions: (p) => door.unregisterPluginActions(p),
    });

    let providedRef: NotebooksProvidedApi | null = null;
    const def = createNotebooksPlugin(
      {
        getState: () => state,
        ...(opts?.machineNames ? { getMachineNames: () => opts.machineNames ?? {} } : {}),
        bus: { notebookBus: inMemNb.bus } as unknown as ControlBus,
      },
      { ...(opts?.distDir ? { distDir: opts.distDir } : {}), skipBootReconcile: true },
    );
    await pluginHost.load({
      manifest: def.manifest,
      setup: async (t) => {
        const origProvide = t.provide.bind(t);
        const cleanup = await def.setup({
          ...t,
          provide: (api) => {
            providedRef = api as unknown as NotebooksProvidedApi;
            origProvide(api);
          },
        });
        return cleanup ?? undefined;
      },
      sql: pluginSql,
    });
    assert.ok(providedRef);
    const provided: NotebooksProvidedApi = providedRef;

    const server = await createControlServer({
      sql,
      pluginHost,
      port: 0,
      host: "127.0.0.1",
      natsUrl: "nats://127.0.0.1:4222",
      noAuthLoopback: false,
    });
    const baseUrl = server.url;
    const wsBase = baseUrl.replace(/^http/, "ws");

    // Provision owner session cookie + PolicyGrant tokens
    await bootstrapOwner(sql, "owner", "test-secret-pass");
    const ownerSession = await loginOwner(sql, "owner", "test-secret-pass");
    const ownerCookie = `${SESSION_COOKIE_NAME}=${ownerSession.token}`;

    const mintToken = async (
      profile: "owner" | "operator" | "viewer",
      scope?: PolicyGrant["scope"],
    ) => {
      const res = await createGrantToken(
        sql,
        {
          label: `test-${profile}`,
          principalKind: "operator_token",
          profile,
          ...(scope ? { scope } : {}),
        },
        "owner",
      );
      return res.token;
    };

    const opToken = await mintToken("operator");
    const viewerToken = await mintToken("viewer");
    const run1Token = await mintToken("operator", { runIds: ["run_1"] });

    return {
      sql,
      door,
      pluginHost,
      server,
      baseUrl,
      wsBase,
      ownerCookie,
      opToken,
      viewerToken,
      run1Token,
      runnerReceivedCtrl,
      runnerReceivedIn,
      provided,
    };
  }

  test("VS Code token flow (/api/status -> /api/kernelspecs -> /api/kernels -> WS v1 channels) & viewer read-only WS gating", async () => {
    const env = await startTestServer();
    try {
      const tokHdr = { authorization: `token ${env.opToken}` };

      // 1. /api, /api/status, /api/me
      const rRoot = await fetch(`${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api`, {
        headers: tokHdr,
      });
      assert.equal(rRoot.status, 200);
      assert.equal(((await rRoot.json()) as { version: string }).version, "2.14.0");

      const rStatus = await fetch(`${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/status`, {
        headers: tokHdr,
      });
      assert.equal(rStatus.status, 200);
      const statusJson = (await rStatus.json()) as { kernels: number };
      assert.equal(statusJson.kernels, 0);

      const rMe = await fetch(`${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/me`, {
        headers: tokHdr,
      });
      assert.equal(rMe.status, 200);

      // 2. /api/kernelspecs synthesizes eligible online machines & excludes legacy-box
      const rSpecs = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/kernelspecs`,
        { headers: tokHdr },
      );
      assert.equal(rSpecs.status, 200);
      const specsJson = (await rSpecs.json()) as {
        default: string;
        kernelspecs: Record<string, { name: string; spec: { display_name: string } }>;
      };
      assert.ok(specsJson.kernelspecs["thermite-gpu-box-1-cuda0"]);
      assert.ok(specsJson.kernelspecs["thermite-mac-studio-1-metal0"]);
      assert.equal(specsJson.kernelspecs["thermite-legacy-box-cuda0"], undefined);

      // 3. POST /api/kernels starts a GPU kernel on gpu-box-1 (status 201)
      // Runner receives kernelSpec="python3" while Jupyter model preserves synthesized "thermite-gpu-box-1-cuda0"
      const rStart = await fetch(`${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/kernels`, {
        method: "POST",
        headers: { ...tokHdr, "content-type": "application/json" },
        body: JSON.stringify({ name: "thermite-gpu-box-1-cuda0" }),
      });
      assert.equal(rStart.status, 201);
      const kernel = (await rStart.json()) as { id: string; name: string; execution_state: string };
      assert.equal(kernel.name, "thermite-gpu-box-1-cuda0");
      assert.equal(kernel.execution_state, "idle");
      assert.equal(env.pluginHost.getExternalMachineLeases("gpu-box-1").length, 1);
      const startCmd = env.runnerReceivedCtrl.find((c) => c.type === "session.start");
      assert.ok(startCmd && startCmd.type === "session.start");
      assert.equal(startCmd.kernelSpec, "python3");

      // 4. Connect WS with v1.kernel.websocket.jupyter.org subprotocol & ?token=
      const conn = await openWs(
        `${env.wsBase}/v1/plugins/notebooks/jupyter-api/api/kernels/${kernel.id}/channels?token=${encodeURIComponent(env.opToken)}`,
        { protocols: [JUPYTER_WS_V1_SUBPROTOCOL] },
      );
      assert.equal(conn.ok, true);
      if (!conn.ok) return;
      assert.equal(conn.protocol, JUPYTER_WS_V1_SUBPROTOCOL);

      const waitReply = waitForMessages(
        conn.ws,
        (ms) =>
          ms.some((m) => m.header.msg_type === "stream") &&
          ms.some((m) => m.header.msg_type === "execute_reply"),
        conn.protocol,
      );
      const payloadBuf = new Uint8Array([9, 8, 7, 6]);
      conn.ws.send(
        encodeJupyterWsV1({
          channel: "shell",
          header: { msg_id: "exec-1", msg_type: "execute_request", version: "5.3" },
          parent_header: {},
          metadata: {},
          content: { code: "print('vscode')" },
          buffers: [payloadBuf],
        }),
      );
      const msgs = await waitReply;
      const streamMsg = msgs.find((m) => m.header.msg_type === "stream");
      assert.ok(streamMsg);
      assert.equal(streamMsg.content.text, "ran:print('vscode')\n");
      assert.deepEqual(streamMsg.buffers?.[0], payloadBuf);
      conn.ws.close();

      // 5. Viewer token connects read-only & is denied execute_request on WS
      const beforeCount = env.runnerReceivedIn.length;
      const viewerConn = await openWs(
        `${env.wsBase}/v1/plugins/notebooks/jupyter-api/api/kernels/${kernel.id}/channels?token=${encodeURIComponent(env.viewerToken)}`,
        { protocols: [JUPYTER_WS_V1_SUBPROTOCOL] },
      );
      assert.equal(viewerConn.ok, true);
      if (!viewerConn.ok) return;
      const waitDeny = waitForMessages(
        viewerConn.ws,
        (ms) => ms.some((m) => m.header.msg_type === "execute_reply"),
        viewerConn.protocol,
      );
      viewerConn.ws.send(
        encodeJupyterWsV1({
          channel: "shell",
          header: { msg_id: "v-exec", msg_type: "execute_request", version: "5.3" },
          parent_header: {},
          metadata: {},
          content: { code: "1 + 1" },
        }),
      );
      const denyMsgs = await waitDeny;
      const denyReply = denyMsgs.find((m) => m.header.msg_type === "execute_reply");
      assert.equal(denyReply?.content.status, "error");
      assert.equal(denyReply?.content.ename, "PermissionError");
      assert.equal(
        env.runnerReceivedIn.length,
        beforeCount,
        "Viewer execute must not reach runner",
      );
      viewerConn.ws.close();

      // 6. Interrupt (204), restart (200), delete (204)
      const rInt = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/kernels/${kernel.id}/interrupt`,
        { method: "POST", headers: tokHdr },
      );
      assert.equal(rInt.status, 204);

      const rRestart = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/kernels/${kernel.id}/restart`,
        { method: "POST", headers: tokHdr },
      );
      assert.equal(rRestart.status, 200);

      const rDel = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/kernels/${kernel.id}`,
        { method: "DELETE", headers: tokHdr },
      );
      assert.equal(rDel.status, 204);
      assert.equal(env.pluginHost.getExternalMachineLeases("gpu-box-1").length, 0);
    } finally {
      await env.server.close();
      await env.pluginHost.unload("notebooks");
    }
  });

  test("enforces XSRF on cookie mutations, PolicyScope on contents/export/blobs, internal caller 403, Notebook 7 HTML config injection & offline fallback", async () => {
    const env = await startTestServer();
    try {
      // Seed an unscoped workspace notebook (with large PNG blob) and a run_1 scoped notebook
      const ownerGrant = createGrantFromProfile({
        id: "g-owner",
        label: "owner",
        profile: "owner",
        grantedBy: "test",
      });
      const pngBytes = Buffer.alloc(70 * 1024, 0x7f);
      const wsNb = await env.provided.store.create(ownerGrant, "owner", {
        id: "nb_ws_secret",
        title: "Workspace Secret",
        doc: {
          nbformat: 4,
          nbformat_minor: 5,
          metadata: {},
          cells: [
            {
              id: "c1",
              cell_type: "code",
              metadata: {},
              execution_count: 1,
              source: "plot()",
              outputs: [
                {
                  output_type: "display_data",
                  data: { "image/png": pngBytes.toString("base64") },
                  metadata: {},
                },
              ],
            },
          ],
        },
      });
      const run1Nb = await env.provided.store.create(ownerGrant, "owner", {
        id: "nb_run1",
        title: "Run 1 Analysis",
        scope: "run",
        scopeId: "run_1",
      });

      const blobRow = await env.sql<{ sha256: string }>`
        SELECT sha256 FROM plugin_notebooks.output_blobs LIMIT 1
      `;
      const wsBlobSha = String(blobRow[0]?.sha256 ?? "");
      assert.ok(wsBlobSha.length === 64);

      // 1. Canonical Notebook 7 HTML host (/jupyter-api/notebooks/*path) sets _xsrf cookie, CSP, and exact jupyter-config-data
      const rHtml = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/notebooks/${wsNb.id}.ipynb?theme=dark`,
        { headers: { cookie: env.ownerCookie } },
      );
      assert.equal(rHtml.status, 200);
      assert.ok(rHtml.headers.get("content-type")?.includes("text/html"));
      assert.equal(
        rHtml.headers.get("content-security-policy"),
        "frame-ancestors 'self'; object-src 'none'; base-uri 'self'",
      );
      const setCookie = rHtml.headers.get("set-cookie") ?? "";
      const xsrfMatch = setCookie.match(/_xsrf=([a-f0-9]+)/);
      assert.ok(xsrfMatch?.[1], "Must set _xsrf cookie");
      const xsrfToken = xsrfMatch[1];

      const htmlText = await rHtml.text();
      assert.ok(htmlText.includes('<link rel="icon" href="data:," />'));
      assert.ok(htmlText.includes('<body class="jp-ThemedContainer" data-notebook="notebooks">'));
      const cfgMatch = htmlText.match(
        /<script id="jupyter-config-data" type="application\/json">([\s\S]*?)<\/script>/,
      );
      assert.ok(cfgMatch?.[1], "Must inject jupyter-config-data JSON");
      const cfg = JSON.parse(cfgMatch[1]) as Record<string, unknown>;
      assert.equal(cfg.baseUrl, "/v1/plugins/notebooks/jupyter-api/");
      assert.equal(cfg.appUrl, "lab");
      assert.equal(cfg.fullStaticUrl, "/v1/plugins/notebooks/jupyter-ui/static");
      assert.equal(cfg.fullLabextensionsUrl, "/v1/plugins/notebooks/jupyter-ui/static");
      assert.deepEqual(cfg.federated_extensions, []);
      assert.deepEqual(cfg.notebookVersion, [7, 6, 6]);
      assert.equal(cfg.themesUrl, "lab/api/themes");
      assert.equal(cfg.fullThemesUrl, "/v1/plugins/notebooks/jupyter-api/lab/api/themes");
      assert.equal(cfg.settingsUrl, "lab/api/settings");
      assert.equal(cfg.fullSettingsUrl, "/v1/plugins/notebooks/jupyter-api/lab/api/settings");
      assert.equal(cfg.translationsApiUrl, "lab/api/translations");
      assert.equal(cfg.licensesUrl, "lab/api/licenses");
      assert.equal(cfg.workspacesApiUrl, "lab/api/workspaces");
      assert.equal(cfg.theme, "JupyterLab Dark");
      assert.equal(cfg.readOnly, false);
      assert.equal(cfg.treePath, `${wsNb.id}.ipynb`);
      assert.ok(Array.isArray(cfg.disabledExtensions) && cfg.disabledExtensions.length > 0);

      // Legacy /jupyter-ui/notebooks/*path alias continues to work
      const rHtmlAlias = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-ui/notebooks/${wsNb.id}.ipynb?theme=light`,
        { headers: { cookie: env.ownerCookie } },
      );
      assert.equal(rHtmlAlias.status, 200);

      // Viewer gets readOnly: true in jupyter-config-data AND Referer ?theme=dark drives GET /lab/api/settings theme
      const rViewerHtml = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/notebooks/${wsNb.id}.ipynb?theme=dark`,
        { headers: { authorization: `Bearer ${env.viewerToken}` } },
      );
      assert.equal(rViewerHtml.status, 200);
      const vHtml = await rViewerHtml.text();
      const vCfg = JSON.parse(
        vHtml.match(
          /<script id="jupyter-config-data" type="application\/json">([\s\S]*?)<\/script>/,
        )?.[1] ?? "{}",
      ) as Record<string, unknown>;
      assert.equal(vCfg.readOnly, true);

      const rRefTheme = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/lab/api/settings/@jupyterlab/apputils-extension:themes`,
        {
          headers: {
            authorization: `Bearer ${env.viewerToken}`,
            referer: `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/notebooks/${wsNb.id}.ipynb?theme=dark`,
          },
        },
      );
      assert.equal(rRefTheme.status, 200);
      assert.equal(
        ((await rRefTheme.json()) as { settings: { theme: string } }).settings.theme,
        "JupyterLab Dark",
      );

      // 2. Cookie mutation WITHOUT X-XSRFToken -> 403 (even if attacker appends ?token=bogus!); WITH matching _xsrf + X-XSRFToken -> 201!
      const rNoXsrf = await fetch(`${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/contents`, {
        method: "POST",
        headers: {
          cookie: `${env.ownerCookie}; _xsrf=${xsrfToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ type: "notebook" }),
      });
      assert.equal(rNoXsrf.status, 403);

      const rBogusTokenXsrfBypass = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/contents?token=bogus`,
        {
          method: "POST",
          headers: {
            cookie: `${env.ownerCookie}; _xsrf=${xsrfToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ type: "notebook" }),
        },
      );
      assert.equal(rBogusTokenXsrfBypass.status, 403);

      const rCrossOrigin = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/contents`,
        {
          method: "POST",
          headers: {
            cookie: `${env.ownerCookie}; _xsrf=${xsrfToken}`,
            "x-xsrftoken": xsrfToken,
            origin: "https://evil.example",
            "content-type": "application/json",
          },
          body: JSON.stringify({ type: "notebook" }),
        },
      );
      assert.equal(rCrossOrigin.status, 403);

      const rWithXsrf = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/contents`,
        {
          method: "POST",
          headers: {
            cookie: `${env.ownerCookie}; _xsrf=${xsrfToken}`,
            "x-xsrftoken": xsrfToken,
            "content-type": "application/json",
          },
          body: JSON.stringify({ type: "notebook" }),
        },
      );
      assert.equal(rWithXsrf.status, 201);

      // 3. Settings PUT/GET persistence + Themes & Translations (0 404s)
      const rPutSet = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/lab/api/settings/@jupyterlab/apputils-extension:themes`,
        {
          method: "PUT",
          headers: {
            cookie: `${env.ownerCookie}; _xsrf=${xsrfToken}`,
            "x-xsrftoken": xsrfToken,
            "content-type": "application/json",
          },
          body: JSON.stringify({ raw: JSON.stringify({ theme: "JupyterLab Dark" }) }),
        },
      );
      assert.equal(rPutSet.status, 204);

      const rGetSet = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/lab/api/settings/@jupyterlab/apputils-extension:themes`,
        { headers: { cookie: env.ownerCookie } },
      );
      assert.equal(rGetSet.status, 200);
      const setData = (await rGetSet.json()) as { settings: { theme: string } };
      assert.equal(setData.settings.theme, "JupyterLab Dark");

      // Upstream JupyterLab 4.6.7 shortcuts-extension race fix: docmanager schema omits jupyter.lab.transform
      const rDocMgr = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/lab/api/settings/@jupyterlab/docmanager-extension:plugin`,
        { headers: { cookie: env.ownerCookie } },
      );
      assert.equal(rDocMgr.status, 200);
      const docMgrData = (await rDocMgr.json()) as { schema: Record<string, unknown> };
      assert.equal(docMgrData.schema["jupyter.lab.transform"], undefined);

      const rTrans = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/lab/api/translations/en`,
      );
      assert.equal(rTrans.status, 200);

      // 0-404 defense-in-depth: /lsp/status & WS /api/events/subscribe
      const rLsp = await fetch(`${env.baseUrl}/v1/plugins/notebooks/jupyter-api/lsp/status`, {
        headers: { cookie: env.ownerCookie },
      });
      assert.equal(rLsp.status, 200);
      assert.equal(((await rLsp.json()) as { status: string }).status, "ok");

      const evConn = await openWs(
        `${env.wsBase}/v1/plugins/notebooks/jupyter-api/api/events/subscribe?token=${encodeURIComponent(env.opToken)}`,
      );
      assert.equal(evConn.ok, true);
      if (evConn.ok) evConn.ws.close();

      // Static asset & theme asset checks when dist/manifest.json is present on disk
      const manifest = loadJupyterUiManifest();
      if (manifest) {
        assert.ok(
          htmlText.includes(`/v1/plugins/notebooks/jupyter-ui/${manifest.entryFiles.mainJs}`),
        );
        const rStatic = await fetch(
          `${env.baseUrl}/v1/plugins/notebooks/jupyter-ui/${manifest.entryFiles.mainJs}`,
        );
        assert.equal(rStatic.status, 200);
        assert.equal(rStatic.headers.get("x-content-type-options"), "nosniff");
        assert.ok(rStatic.headers.get("cache-control")?.includes("immutable"));

        const rTheme = await fetch(
          `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/lab/api/themes/@jupyterlab/theme-dark-extension/index.css`,
        );
        assert.equal(rTheme.status, 200);
      }

      // 4. PolicyScope enforcement on /api/contents/*, /export.ipynb, and /blobs/:sha256
      const run1Hdr = { authorization: `token ${env.run1Token}` };
      const rOkContent = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/contents/${run1Nb.id}.ipynb`,
        { headers: run1Hdr },
      );
      assert.equal(rOkContent.status, 200);

      const rForbiddenContent = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/contents/${wsNb.id}.ipynb`,
        { headers: run1Hdr },
      );
      assert.equal(rForbiddenContent.status, 403);

      const rForbiddenExport = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/items/${wsNb.id}/export.ipynb`,
        { headers: { authorization: `Bearer ${env.run1Token}` } },
      );
      assert.equal(rForbiddenExport.status, 403);

      const rOkExport = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/items/${run1Nb.id}/export.ipynb`,
        { headers: { authorization: `Bearer ${env.run1Token}` } },
      );
      assert.equal(rOkExport.status, 200);
      assert.ok(rOkExport.headers.get("content-disposition")?.includes("attachment"));

      const rForbiddenBlob = await fetch(`${env.baseUrl}/v1/plugins/notebooks/blobs/${wsBlobSha}`, {
        headers: { authorization: `Bearer ${env.run1Token}` },
      });
      assert.equal(rForbiddenBlob.status, 403);

      const rOkBlob = await fetch(`${env.baseUrl}/v1/plugins/notebooks/blobs/${wsBlobSha}`, {
        headers: { cookie: env.ownerCookie },
      });
      assert.equal(rOkBlob.status, 200);
      assert.equal(rOkBlob.headers.get("content-security-policy"), "default-src 'none'");
      assert.equal(rOkBlob.headers.get("content-type"), "image/png");

      // 5. Internal caller header blocked 403 on Jupyter API
      const rInternal = await fetch(`${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/status`, {
        headers: {
          authorization: `token ${env.opToken}`,
          "x-thermite-internal-role": "run_worker",
        },
      });
      assert.equal(rInternal.status, 403);

      // 6. Sessions API lifecycle
      const rCreateSess = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/sessions`,
        {
          method: "POST",
          headers: { ...run1Hdr, "content-type": "application/json" },
          body: JSON.stringify({
            path: `${run1Nb.id}.ipynb`,
            name: `${run1Nb.id}.ipynb`,
            type: "notebook",
            kernel: { name: "thermite-mac-studio-1-metal0" },
          }),
        },
      );
      assert.equal(rCreateSess.status, 201);
      const sess = (await rCreateSess.json()) as { id: string; kernel: { id: string } };
      assert.ok(sess.id);

      const rDelSess = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/sessions/${sess.id}`,
        { method: "DELETE", headers: run1Hdr },
      );
      assert.equal(rDelSess.status, 204);
    } finally {
      await env.server.close();
      await env.pluginHost.unload("notebooks");
    }

    // 7. Offline fallback HTML when dist/manifest.json is absent
    const emptyDist = await mkdtemp(join(tmpdir(), "thermite-nb-nodist-"));
    const offlineEnv = await startTestServer({ distDir: emptyDist });
    try {
      const rFallback = await fetch(
        `${offlineEnv.baseUrl}/v1/plugins/notebooks/jupyter-ui/notebooks/demo.ipynb`,
        { headers: { authorization: `Bearer ${offlineEnv.opToken}` } },
      );
      assert.equal(rFallback.status, 200);
      const body = await rFallback.text();
      assert.ok(body.includes('data-thermite-offline-fallback="true"'));
      assert.ok(body.includes('id="jupyter-config-data"'));
    } finally {
      await offlineEnv.server.close();
      await offlineEnv.pluginHost.unload("notebooks");
      await rm(emptyDist, { recursive: true, force: true });
    }
  });

  test("Jupyter API errors include top-level message/reason, /api/kernelspecs synthesizes friendly-named All GPUs multi-device specs, /api/contents binds defaultTarget kernelspec, and UI buildTargetOptions handles multi-GPU without Alpine defaultImage", async () => {
    const dualMachine = makeMachine({
      machineId: "m_dual_gpu",
      wallPlugin: "wall-container",
      devices: [
        { id: "cpu-0", kind: "cpu", name: "Xeon (8 cores)", cpuCores: 8 },
        {
          id: "cuda-0",
          kind: "cuda",
          name: "Tesla V100-32GB",
          memoryBytes: 32 * 1024 ** 3,
          fractionalCapabilities: {
            supported: true,
            modes: ["exclusive", "unisolated_time_slice"],
            minMilliShare: 100,
          },
        },
        {
          id: "cuda-1",
          kind: "cuda",
          name: "Tesla V100-32GB",
          memoryBytes: 32 * 1024 ** 3,
          fractionalCapabilities: {
            supported: true,
            modes: ["exclusive", "unisolated_time_slice"],
            minMilliShare: 100,
          },
        },
      ],
      runtimeCapabilities: {
        containerEngine: "podman",
        defaultImage: "docker.io/library/alpine:3.20",
        notebooksSupported: true,
        allowNotebookEgress: false,
      },
    });
    const env = await startTestServer({
      extraMachines: { m_dual_gpu: dualMachine },
      machineNames: {
        m_dual_gpu: "dual-v100-box",
        "gpu-box-1": "gpu-box-1",
        "mac-studio-1": "mac-studio-1",
      },
      onCtrlOverride: (mid, cmd) => {
        if (mid === "gpu-box-1" && cmd.type === "session.start") {
          return {
            reqId: cmd.reqId,
            ok: false,
            machineId: mid,
            bootId: "boot-1",
            errorCode: "KERNEL_SPEC_MISSING",
            error: "Kernel spec 'python3' requires ipykernel and jupyter_client in image 'alpine'.",
          };
        }
        return undefined;
      },
    });
    try {
      const tokHdr = { authorization: `token ${env.opToken}` };

      // 1. /api/kernelspecs emits friendly machine name + All GPUs multi-device spec first
      const rSpecs = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/kernelspecs`,
        { headers: tokHdr },
      );
      assert.equal(rSpecs.status, 200);
      const specsJson = (await rSpecs.json()) as {
        default: string;
        kernelspecs: Record<
          string,
          {
            name: string;
            spec: {
              display_name: string;
              metadata?: {
                thermite?: { machineId: string; deviceIds: string[]; gpuMilliShare: number };
              };
            };
          }
        >;
      };
      const allGpusSpec = specsJson.kernelspecs["thermite-m-dual-gpu-all-gpus"];
      assert.ok(allGpusSpec, "multi-GPU machine must synthesize an all-gpus kernelspec");
      assert.ok(
        allGpusSpec.spec.display_name.includes("dual-v100-box"),
        `expected friendly machine name, got: ${allGpusSpec.spec.display_name}`,
      );
      assert.ok(allGpusSpec.spec.display_name.includes("All GPUs (2x Tesla V100-32GB)"));
      assert.deepEqual(allGpusSpec.spec.metadata?.thermite?.deviceIds, ["cuda-0", "cuda-1"]);
      assert.equal(allGpusSpec.spec.metadata?.thermite?.gpuMilliShare, 2000);
      assert.equal(specsJson.default, "thermite-m-dual-gpu-all-gpus");

      // 2. Starting session on All GPUs dispatches BOTH GPUs and leases both on Control
      const ownerGrant = createGrantFromProfile({
        id: "g-owner-allgpu",
        label: "owner",
        profile: "owner",
        grantedBy: "test",
      });
      const nb = await env.provided.store.create(ownerGrant, "owner", {
        title: "multi-gpu.ipynb",
        defaultTarget: {
          machineId: "m_dual_gpu",
          deviceIds: ["cuda-0", "cuda-1"],
          gpuMilliShare: 2000,
        },
      });
      const rContent = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/contents/${nb.id}.ipynb`,
        { headers: tokHdr },
      );
      assert.equal(rContent.status, 200);
      const contentJson = (await rContent.json()) as {
        content: { metadata: { kernelspec: { name: string; display_name: string } } };
      };
      assert.equal(
        contentJson.content.metadata.kernelspec.name,
        "thermite-m-dual-gpu-all-gpus",
        "GET /api/contents must bind generic python3 metadata to matching synthesized All GPUs kernelspec",
      );

      const rStartAll = await fetch(
        `${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/sessions`,
        {
          method: "POST",
          headers: { ...tokHdr, "content-type": "application/json" },
          body: JSON.stringify({
            path: `${nb.id}.ipynb`,
            name: `${nb.id}.ipynb`,
            type: "notebook",
            kernel: { name: "thermite-m-dual-gpu-all-gpus" },
          }),
        },
      );
      assert.equal(rStartAll.status, 201);
      const startCmd = env.runnerReceivedCtrl.find(
        (c): c is Extract<NotebookCtrlCommand, { type: "session.start" }> =>
          c.type === "session.start" && c.notebookId === nb.id,
      );
      assert.ok(startCmd);
      assert.deepEqual(startCmd.deviceIds, ["cuda-0", "cuda-1"]);
      assert.equal(startCmd.milliShare, 2000);
      const leases = env.pluginHost.getExternalMachineLeases("m_dual_gpu");
      assert.equal(leases.length, 1);
      assert.deepEqual(leases[0]?.resourceLease.deviceIds, ["cuda-0", "cuda-1"]);

      // 3. Error on /jupyter-api/api/sessions returns top-level `message` + `reason` for Notebook 7
      const rErr = await fetch(`${env.baseUrl}/v1/plugins/notebooks/jupyter-api/api/sessions`, {
        method: "POST",
        headers: { ...tokHdr, "content-type": "application/json" },
        body: JSON.stringify({
          path: "missing-ipykernel.ipynb",
          name: "missing-ipykernel.ipynb",
          type: "notebook",
          kernel: { name: "thermite-gpu-box-1-cuda0" },
        }),
      });
      assert.equal(rErr.status, 409);
      const errBody = (await rErr.json()) as {
        message?: string;
        reason?: string;
        error?: { code: string; message: string };
      };
      assert.ok(
        errBody.message?.includes("ipykernel"),
        `Jupyter API 409 must include top-level message, got: ${JSON.stringify(errBody)}`,
      );
      assert.equal(errBody.reason, "CONFLICT");
      assert.equal(errBody.error?.code, "CONFLICT");

      // 4. UI buildTargetOptions & resolveTargetOption expose All GPUs + distinct device IDs & drop Alpine defaultImage
      const uiModuleUrl = new URL("../src/plugins/notebooks/ui/client.mjs", import.meta.url).href;
      const uiMod = (await import(uiModuleUrl)) as {
        buildTargetOptions: (machines: unknown[]) => Array<{
          id: string;
          machineId: string;
          deviceIds: string[];
          isAllGpus: boolean;
          gpuMilliShare: number;
          optionLabel: string;
          defaultImage: string;
          kernelspecId: string;
        }>;
        resolveTargetOption: (
          options: unknown[],
          spec: { machineId?: string; deviceIds?: string[]; gpuMilliShare?: number },
        ) => { id: string; isAllGpus: boolean; deviceIds: string[] } | null;
      };
      const opts = uiMod.buildTargetOptions([
        {
          machineId: "m_dual_gpu",
          name: "dual-v100-box",
          status: "online",
          wallPlugin: "wall-container",
          wallPassed: true,
          degraded: false,
          devices: dualMachine.devices,
          runtimeCapabilities: dualMachine.runtimeCapabilities,
        },
      ]);
      assert.equal(opts[0]?.isAllGpus, true);
      assert.deepEqual(opts[0]?.deviceIds, ["cuda-0", "cuda-1"]);
      assert.equal(opts[0]?.gpuMilliShare, 2000);
      assert.equal(opts[0]?.kernelspecId, "thermite-m-dual-gpu-all-gpus");
      assert.equal(opts[0]?.defaultImage, "", "must not prefill wall self-test alpine image");
      const labels = opts.map((o) => o.optionLabel);
      assert.equal(new Set(labels).size, labels.length, "target labels must be unique per device");
      assert.ok(labels.some((l) => l.includes("cuda-0")));
      assert.ok(labels.some((l) => l.includes("cuda-1")));
      const resolved = uiMod.resolveTargetOption(opts, {
        machineId: "m_dual_gpu",
        deviceIds: ["cuda-1", "cuda-0"],
        gpuMilliShare: 2000,
      });
      assert.equal(resolved?.isAllGpus, true);
      assert.deepEqual(resolved?.deviceIds, ["cuda-0", "cuda-1"]);
    } finally {
      await env.server.close();
      await env.pluginHost.unload("notebooks");
    }
  });

  test("Notebook 7 UUID-path session handshake, PATCH rename/kernel switch, friendly DEVICE_BUSY errors, kernelspec target sync, busy auto-start guard, and UI availability sorting", async () => {
    const dualBusyMachine = makeMachine({
      machineId: "m_gpu_a",
      wallPlugin: "wall-container",
      devices: [
        { id: "cpu-0", kind: "cpu", name: "Xeon (8 cores)", cpuCores: 8 },
        {
          id: "cuda-0",
          kind: "cuda",
          name: "Tesla V100-32GB",
          memoryBytes: 32 * 1024 ** 3,
          fractionalCapabilities: {
            supported: true,
            modes: ["exclusive", "unisolated_time_slice"],
            minMilliShare: 100,
          },
        },
        {
          id: "cuda-1",
          kind: "cuda",
          name: "Tesla V100-32GB",
          memoryBytes: 32 * 1024 ** 3,
          fractionalCapabilities: {
            supported: true,
            modes: ["exclusive", "unisolated_time_slice"],
            minMilliShare: 100,
          },
        },
      ],
      activeJobs: ["preview:run_active_1:lane-1:1_1"],
      telemetry: [
        { id: "cuda-0", allocatedMilliShare: 0, activeSlots: 0, drained: true },
        {
          id: "cuda-1",
          allocatedMilliShare: 1000,
          activeSlots: 1,
          isolationMode: "exclusive",
          drained: false,
        },
      ],
    });
    const dualFreeMachine = makeMachine({
      machineId: "m_gpu_b",
      wallPlugin: "wall-container",
      devices: [
        { id: "cpu-0", kind: "cpu", name: "Xeon (8 cores)", cpuCores: 8 },
        {
          id: "cuda-0",
          kind: "cuda",
          name: "Tesla V100-32GB",
          memoryBytes: 32 * 1024 ** 3,
          fractionalCapabilities: {
            supported: true,
            modes: ["exclusive", "unisolated_time_slice"],
            minMilliShare: 100,
          },
        },
        {
          id: "cuda-1",
          kind: "cuda",
          name: "Tesla V100-32GB",
          memoryBytes: 32 * 1024 ** 3,
          fractionalCapabilities: {
            supported: true,
            modes: ["exclusive", "unisolated_time_slice"],
            minMilliShare: 100,
          },
        },
      ],
      telemetry: [
        { id: "cuda-0", allocatedMilliShare: 0, activeSlots: 0, drained: true },
        { id: "cuda-1", allocatedMilliShare: 0, activeSlots: 0, drained: true },
      ],
    });

    const sql = await createTestPgSql();
    await migrateControlDb(sql);
    const pluginSql = await createPluginSql(sql, "notebooks");
    const state: ControlState = {
      ...createInitialState(),
      machines: {
        m_gpu_a: dualBusyMachine,
        m_gpu_b: dualFreeMachine,
      },
      runs: {
        run_active_1: {
          runId: "run_active_1",
          campaignId: "camp_1",
          campaignYaml: "name: gpu-kernel-campaign\nmode: goal\n",
          status: "running",
          mode: "goal",
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          judgeEpoch: 1,
          attempts: [],
          lanes: {},
          directives: [],
          needs: [],
        } as unknown as ControlState["runs"][string],
      },
      jobs: {
        "preview:run_active_1:lane-1:1_1": {
          jobId: "preview:run_active_1:lane-1:1_1",
          runId: "run_active_1",
          machineId: "m_gpu_a",
          deviceIds: ["cuda-1"],
          resourceLease: { gpuMilliShare: 1000, deviceIds: ["cuda-1"], exclusive: true },
          status: "running",
          createdAt: 1_700_000_000_000,
        } as unknown as ControlState["jobs"][string],
      },
    };

    const inMemNb = createInMemoryNotebookBus();
    const runnerCtrl: NotebookCtrlCommand[] = [];
    for (const mid of ["m_gpu_a", "m_gpu_b"]) {
      inMemNb.registerRunner(mid, {
        onCtrl: (cmd): NotebookCtrlReply => {
          runnerCtrl.push(cmd);
          return {
            reqId: cmd.reqId,
            ok: true,
            machineId: mid,
            bootId: "boot-1",
            sessionId: "sessionId" in cmd ? cmd.sessionId : undefined,
            state: "idle",
          };
        },
        onIn: async () => {},
      });
    }
    const door = createDoorExecutor({ handlers: {}, installedPluginPrefixes: ["notebooks"] });
    const pluginHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: (name, input, grant) =>
        door.execute(name, input, { principalId: "plugin:notebooks", grant, nowMs: Date.now() }),
      registerPluginActions: (p, b) => door.registerPluginActions(p, b),
      unregisterPluginActions: (p) => door.unregisterPluginActions(p),
    });
    let providedRef: NotebooksProvidedApi | null = null;
    const def = createNotebooksPlugin(
      {
        getState: () => state,
        getMachineNames: () => ({ m_gpu_a: "gpu-node-a", m_gpu_b: "gpu-node-b" }),
        bus: { notebookBus: inMemNb.bus } as unknown as ControlBus,
      },
      { skipBootReconcile: true },
    );
    await pluginHost.load({
      manifest: def.manifest,
      setup: async (t) => {
        const origProvide = t.provide.bind(t);
        const cleanup = await def.setup({
          ...t,
          provide: (api) => {
            providedRef = api as unknown as NotebooksProvidedApi;
            origProvide(api);
          },
        });
        return cleanup ?? undefined;
      },
      sql: pluginSql,
    });
    assert.ok(providedRef);
    const provided: NotebooksProvidedApi = providedRef;
    const server = await createControlServer({
      sql,
      pluginHost,
      port: 0,
      host: "127.0.0.1",
      natsUrl: "nats://127.0.0.1:4222",
      noAuthLoopback: false,
    });

    try {
      await bootstrapOwner(sql, "owner", "test-secret-pass");
      const opToken = (
        await createGrantToken(
          sql,
          { label: "op", principalKind: "operator_token", profile: "operator" },
          "owner",
        )
      ).token;
      const tokHdr = { authorization: `token ${opToken}`, "content-type": "application/json" };
      const ownerGrant = createGrantFromProfile({
        id: "g-owner-reg",
        label: "owner",
        profile: "owner",
        grantedBy: "test",
      });

      // Seed a notebook whose saved defaultTarget is gpu-node-a All 2 GPUs (where cuda-1 is leased!)
      const nb = await provided.store.create(ownerGrant, "owner", {
        title: "v100-check.ipynb",
        defaultTarget: {
          machineId: "m_gpu_a",
          deviceIds: ["cuda-0", "cuda-1"],
          gpuMilliShare: 2000,
          kernelSpec: "thermite-m-gpu-a-all-gpus",
        },
        doc: {
          nbformat: 4,
          nbformat_minor: 5,
          metadata: {
            kernelspec: {
              name: "thermite-m-gpu-a-all-gpus",
              display_name: "Thermite · gpu-node-a · All GPUs",
              language: "python",
            },
          },
          cells: [],
        },
      });

      // 1. /api/kernelspecs marks busy specs and picks an AVAILABLE GPU spec (gpu-node-b) as default!
      const rSpecs = await fetch(`${server.url}/v1/plugins/notebooks/jupyter-api/api/kernelspecs`, {
        headers: { authorization: `token ${opToken}` },
      });
      assert.equal(rSpecs.status, 200);
      const specsJson = (await rSpecs.json()) as {
        default: string;
        kernelspecs: Record<string, { spec: { display_name: string } }>;
      };
      assert.equal(
        specsJson.default,
        "thermite-m-gpu-b-all-gpus",
        "default kernelspec must prefer an available GPU target over a busy one",
      );
      assert.ok(
        specsJson.kernelspecs["thermite-m-gpu-a-all-gpus"]?.spec.display_name
          .toLowerCase()
          .includes("busy"),
        `busy kernelspec must indicate busy status, got: ${specsJson.kernelspecs["thermite-m-gpu-a-all-gpus"]?.spec.display_name}`,
      );

      // 2. GET /api/contents while stopped on a busy target suppresses kernelspec auto-start (no immediate 409 modal!)
      const rBusyContent = await fetch(
        `${server.url}/v1/plugins/notebooks/jupyter-api/api/contents/${nb.id}.ipynb`,
        { headers: { authorization: `token ${opToken}` } },
      );
      assert.equal(rBusyContent.status, 200);
      const busyContent = (await rBusyContent.json()) as {
        content: { metadata: { kernelspec?: { name?: string } } };
      };
      assert.equal(
        busyContent.content.metadata.kernelspec?.name ?? "",
        "",
        "GET /api/contents must suppress auto-start kernelspec when saved target is currently leased and stopped",
      );

      // 3. Explicit POST /api/sessions on leased gpu-node-a All GPUs returns friendly machine name, lease holder, & free alternatives!
      const rBusyStart = await fetch(
        `${server.url}/v1/plugins/notebooks/jupyter-api/api/sessions`,
        {
          method: "POST",
          headers: tokHdr,
          body: JSON.stringify({
            path: "temp-uuid-busy-1",
            name: `${nb.id}.ipynb`,
            type: "notebook",
            kernel: { name: "thermite-m-gpu-a-all-gpus" },
          }),
        },
      );
      assert.equal(rBusyStart.status, 409);
      const busyErr = (await rBusyStart.json()) as { message?: string };
      assert.ok(
        busyErr.message?.includes("gpu-node-a"),
        `409 must use friendly machine name, got: ${busyErr.message}`,
      );
      assert.ok(
        busyErr.message?.includes("cuda-1") && busyErr.message?.includes("gpu-kernel-campaign"),
        `409 must identify leased device and active run holder, got: ${busyErr.message}`,
      );
      assert.ok(
        busyErr.message?.includes("gpu-node-b") || busyErr.message?.includes("cuda-0"),
        `409 must suggest free alternative GPU targets, got: ${busyErr.message}`,
      );

      // 4. Updating defaultTarget via store.save syncs doc.metadata.kernelspec on GET /api/contents (even over previous thermite-* kernelspec)
      await provided.store.save(ownerGrant, "owner", {
        notebookId: nb.id,
        defaultTarget: {
          machineId: "m_gpu_b",
          deviceIds: ["cuda-0", "cuda-1"],
          gpuMilliShare: 2000,
          kernelSpec: "thermite-m-gpu-b-all-gpus",
        },
      });
      const rSyncedContent = await fetch(
        `${server.url}/v1/plugins/notebooks/jupyter-api/api/contents/${nb.id}.ipynb`,
        { headers: { authorization: `token ${opToken}` } },
      );
      assert.equal(rSyncedContent.status, 200);
      const syncedContent = (await rSyncedContent.json()) as {
        content: { metadata: { kernelspec?: { name?: string } } };
      };
      assert.equal(
        syncedContent.content.metadata.kernelspec?.name,
        "thermite-m-gpu-b-all-gpus",
        "GET /api/contents must reflect updated defaultTarget over stale thermite-* metadata",
      );

      // 5. Notebook 7 UUID-path handshake: POST /api/sessions with path=<uuid>, name=<nbId>.ipynb
      const tempUuid = "9f12a0e4-1234-4abc-8def-0123456789ab";
      const rUuidStart = await fetch(
        `${server.url}/v1/plugins/notebooks/jupyter-api/api/sessions`,
        {
          method: "POST",
          headers: tokHdr,
          body: JSON.stringify({
            path: tempUuid,
            name: `${nb.id}.ipynb`,
            type: "notebook",
            kernel: { name: "thermite-m-gpu-b-all-gpus" },
          }),
        },
      );
      assert.equal(rUuidStart.status, 201);
      const uuidSess = (await rUuidStart.json()) as {
        id: string;
        path: string;
        name: string;
        kernel: { id: string; name: string };
      };
      assert.equal(
        uuidSess.path,
        tempUuid,
        "POST /api/sessions must echo Notebook 7's temporary UUID path so SessionContext does not immediately shut it down",
      );
      const startCmd = runnerCtrl.find(
        (c): c is Extract<NotebookCtrlCommand, { type: "session.start" }> =>
          c.type === "session.start",
      );
      assert.ok(startCmd, "runner must receive session.start");
      assert.equal(
        startCmd.notebookId,
        nb.id,
        "POST /api/sessions must resolve notebookId from body.name when body.path is a temp UUID (preventing orphan volumes)",
      );
      assert.equal(startCmd.workspaceVolume, nb.workspaceVolume);

      // 6. Notebook 7 immediately calls PATCH /api/sessions/:id to set final path + name
      const rPatchPath = await fetch(
        `${server.url}/v1/plugins/notebooks/jupyter-api/api/sessions/${uuidSess.id}`,
        {
          method: "PATCH",
          headers: tokHdr,
          body: JSON.stringify({ path: `${nb.id}.ipynb`, name: `${nb.id}.ipynb` }),
        },
      );
      assert.equal(rPatchPath.status, 200);
      const renamedSess = (await rPatchPath.json()) as { id: string; path: string; name: string };
      assert.equal(renamedSess.path, `${nb.id}.ipynb`);

      // 7. PATCH /api/sessions/:id with a new kernel.name switches the running kernel to gpu-node-a cuda-0!
      const rPatchKernel = await fetch(
        `${server.url}/v1/plugins/notebooks/jupyter-api/api/sessions/${uuidSess.id}`,
        {
          method: "PATCH",
          headers: tokHdr,
          body: JSON.stringify({ kernel: { name: "thermite-m-gpu-a-cuda-0" } }),
        },
      );
      assert.equal(rPatchKernel.status, 200);
      const switchedSess = (await rPatchKernel.json()) as {
        id: string;
        kernel: { id: string; name: string };
      };
      assert.equal(switchedSess.kernel.name, "thermite-m-gpu-a-cuda-0");
      assert.notEqual(switchedSess.kernel.id, uuidSess.kernel.id);
      assert.equal(
        pluginHost.getExternalMachineLeases("m_gpu_b").length,
        0,
        "old gpu-node-b lease must be released after PATCH kernel switch",
      );
      assert.equal(pluginHost.getExternalMachineLeases("m_gpu_a").length, 1);

      // 7b. POST /api/sessions with a DIFFERENT kernel on the same notebook cleanly replaces its active session!
      const rReplaceViaSessions = await fetch(
        `${server.url}/v1/plugins/notebooks/jupyter-api/api/sessions`,
        {
          method: "POST",
          headers: tokHdr,
          body: JSON.stringify({
            path: "temp-uuid-replace-2",
            name: `${nb.id}.ipynb`,
            type: "notebook",
            kernel: { name: "thermite-m-gpu-b-cuda-0" },
          }),
        },
      );
      assert.equal(rReplaceViaSessions.status, 201);
      const replaced = (await rReplaceViaSessions.json()) as {
        id: string;
        path: string;
        kernel: { id: string; name: string };
      };
      assert.equal(replaced.path, "temp-uuid-replace-2");
      assert.equal(replaced.kernel.name, "thermite-m-gpu-b-cuda-0");
      assert.notEqual(replaced.kernel.id, switchedSess.kernel.id);
      assert.equal(pluginHost.getExternalMachineLeases("m_gpu_a").length, 0);
      assert.equal(pluginHost.getExternalMachineLeases("m_gpu_b").length, 1);

      // 8. UI buildTargetOptions marks busy devices from telemetry & sorts free GPUs ahead of busy GPUs
      const uiModuleUrl = new URL("../src/plugins/notebooks/ui/client.mjs", import.meta.url).href;
      const uiMod = (await import(uiModuleUrl)) as {
        buildTargetOptions: (
          machines: unknown[],
          currentSession?: unknown,
        ) => Array<{
          id: string;
          machineId: string;
          deviceIds: string[];
          isAllGpus: boolean;
          available: boolean;
          optionLabel: string;
        }>;
        formatCompactImage: (image: string) => string;
      };
      const opts = uiMod.buildTargetOptions([
        { ...dualBusyMachine, name: "gpu-node-a" },
        { ...dualFreeMachine, name: "gpu-node-b" },
      ]);
      assert.equal(
        opts[0]?.machineId,
        "m_gpu_b",
        "free gpu-node-b must sort ahead of busy gpu-node-a",
      );
      assert.equal(opts[0]?.available, true);
      const aAll = opts.find((o) => o.machineId === "m_gpu_a" && o.isAllGpus);
      const aCuda0 = opts.find(
        (o) => o.machineId === "m_gpu_a" && !o.isAllGpus && o.deviceIds[0] === "cuda-0",
      );
      const aCuda1 = opts.find(
        (o) => o.machineId === "m_gpu_a" && !o.isAllGpus && o.deviceIds[0] === "cuda-1",
      );
      assert.equal(aAll?.available, false);
      assert.ok(aAll?.optionLabel.includes("1/2 GPUs free"));
      assert.equal(aCuda0?.available, true);
      assert.equal(aCuda1?.available, false);
      assert.ok(aCuda1?.optionLabel.includes("busy"));

      // 9. buildTargetOptions subtracts the active notebook's own lease so its own GPU does not say "busy"
      const optsOwnLease = uiMod.buildTargetOptions(
        [
          { ...dualBusyMachine, name: "gpu-node-a" },
          { ...dualFreeMachine, name: "gpu-node-b" },
        ],
        {
          state: "idle",
          machineId: "m_gpu_a",
          deviceIds: ["cuda-1"],
          milliShare: 1000,
        },
      );
      const aOwnAll = optsOwnLease.find((o) => o.machineId === "m_gpu_a" && o.isAllGpus);
      const aOwnCuda1 = optsOwnLease.find(
        (o) => o.machineId === "m_gpu_a" && !o.isAllGpus && o.deviceIds[0] === "cuda-1",
      );
      assert.equal(aOwnAll?.available, true);
      assert.equal(aOwnCuda1?.available, true);
      assert.ok(
        !aOwnCuda1?.optionLabel.includes("busy"),
        `notebook's own active GPU should not display busy, got: ${aOwnCuda1?.optionLabel}`,
      );

      // 10. formatCompactImage compacts pinned @sha256 digests cleanly while preserving tagged images
      assert.equal(
        uiMod.formatCompactImage(
          "quay.io/jupyter/minimal-notebook@sha256:5b868d38f2b454cb22abb077052d341d3d7aeec2315c296c44de3b1278425782",
        ),
        "quay.io/jupyter/minimal-notebook@sha256:5b868d38f2b4…",
      );
      assert.equal(
        uiMod.formatCompactImage("quay.io/jupyter/minimal-notebook:python-3.12"),
        "quay.io/jupyter/minimal-notebook:python-3.12",
      );

      // 11. Notebook 7 toolbar settings disable the redundant kernelName picker (Thermite subbar owns target switching)
      const rPanelSettings = await fetch(
        `${server.url}/v1/plugins/notebooks/jupyter-api/lab/api/settings/@jupyterlab/notebook-extension:panel`,
        { headers: { authorization: `token ${opToken}` } },
      );
      assert.equal(rPanelSettings.status, 200);
      const panelSettings = (await rPanelSettings.json()) as {
        settings?: { toolbar?: Array<{ name?: string; disabled?: boolean }> };
      };
      assert.ok(
        panelSettings.settings?.toolbar?.some(
          (item) => item.name === "kernelName" && item.disabled === true,
        ),
        `expected kernelName disabled in @jupyterlab/notebook-extension:panel settings, got: ${JSON.stringify(panelSettings.settings)}`,
      );
    } finally {
      await server.close();
      await pluginHost.unload("notebooks");
    }
  });
});
