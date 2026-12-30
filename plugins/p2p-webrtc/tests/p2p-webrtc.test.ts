import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { createUser } from "@nats-io/nkeys";
import { createControlServer, createPluginSql } from "@thermite/control";
import { createThermiteClient } from "@thermite/core/client";
import { createPluginHost, PluginManifestSchema } from "@thermite/core/plugin";
import {
  createNatsRunnerBus,
  fetchCommitFromControl,
  loadRunnerPluginModule,
} from "@thermite/runner";
import { WebSocket, WebSocketServer } from "ws";
import { startSignalServer as startSignalRelayServer } from "../../../deploy/signal/src/node-server.ts";
import {
  type CfDurableObjectState,
  type CfEnv,
  type CfWebSocket,
  createWorkerHandler,
  SignalRoomDO,
} from "../../../deploy/signal/src/worker.ts";
import { createTestBus } from "../../../packages/control/tests/helpers/bus-test.ts";
import { createTestPgSql } from "../../../packages/control/tests/helpers/pg-test.ts";
import {
  attachControlBridges,
  autoNegotiateAndJoin,
  buildRtcConfig,
  completeNoiseHandshake,
  connectWebRtcOverSignal,
  createChannelCipher,
  createDataChannelWsFactory,
  createHttpFrameParser,
  createNoiseInit,
  createP2pWebrtcPlugin,
  createRunnerTransport,
  DEFAULT_DIRECT_TIMEOUT_MS,
  DEFAULT_OVERLAY_TIMEOUT_MS,
  decodePairToken,
  deriveControlSecret,
  deriveRoomId,
  detectLocalEndpoints,
  directAndHint,
  encodeHttpFrame,
  encodePairToken,
  extractSdpFingerprint,
  formatEd25519Fingerprint,
  formatMissingTailscalePluginDiagnostic,
  formatProbeDiagnostics,
  formatSymmetricNatDiagnostic,
  generateEd25519Identity,
  getActivePeerCount,
  HTTP_FRAME,
  isAllowedControlRpcRequest,
  isAllowedGitHttpRequest,
  isContainerEnvironment,
  isRoutableIpv4,
  joinWithPairToken,
  mirrorContainerHostCandidate,
  negotiateTransportWaterfall,
  normalizeSignalUrl,
  openSignalBox,
  P2P_WEBRTC_MANIFEST,
  PAIR_TOKEN_PREFIX,
  type PairTokenPayloadV1,
  pairRunner,
  parseReqHead,
  parseUdpPortRange,
  probeHealthInfo,
  respondNoiseHandshake,
  sealSignalBox,
  startLoopbackHttpProxy,
  type WebRtcPeerSession,
} from "../src/index.ts";

const execFileP = promisify(execFile);

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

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

async function createSampleBareRepo(
  reposDir: string,
  repoId: string,
): Promise<{ commitSha: string; bigBlob: Buffer }> {
  const workDir = join(reposDir, `_src_${repoId}`);
  const bareDir = join(reposDir, `${repoId}.git`);
  await mkdir(workDir, { recursive: true });
  const git = (cwd: string, args: string[]) =>
    execFileP("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Thermite Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Thermite Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
  const bigBlob = randomBytes(32_768);
  await git(reposDir, ["init", "--bare", bareDir]);
  await git(workDir, ["init"]);
  await writeFile(join(workDir, "hello.txt"), "p2p-webrtc-git-ok\n", "utf8");
  await writeFile(join(workDir, "payload.bin"), bigBlob);
  await git(workDir, ["add", "hello.txt", "payload.bin"]);
  await git(workDir, ["commit", "-m", "init"]);
  const { stdout } = await git(workDir, ["rev-parse", "HEAD"]);
  await git(workDir, ["push", bareDir, "HEAD:refs/heads/main"]);
  await rm(workDir, { recursive: true, force: true });
  return { commitSha: stdout.trim(), bigBlob };
}

async function startMockNatsWsServer() {
  const frames: string[] = [];
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/nats" });
  await new Promise<void>((r) => wss.once("listening", r));
  const port = (wss.address() as AddressInfo).port;
  wss.on("connection", (sock) => {
    const info = JSON.stringify({
      server_id: "p2p-e2e-nats",
      version: "2.11.0",
      proto: 1,
      max_payload: 1_048_576,
      headers: true,
      nonce: "p2p-nonce-77",
    });
    sock.send(Buffer.from(`INFO ${info}\r\n`));
    sock.on("message", (raw) => {
      const txt = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      frames.push(txt);
      if (txt.includes("PING\r\n")) sock.send(Buffer.from("PONG\r\n"));
    });
  });
  return {
    url: `ws://127.0.0.1:${port}/nats`,
    frames,
    close: () =>
      new Promise<void>((done) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => done());
      }),
  };
}

// Live local WS harness backed by the real Cloudflare Worker + SignalRoomDO (`deploy/signal/src/worker.ts`).
async function startCfWorkerRelayBridge() {
  const worker = createWorkerHandler();
  const rooms = new Map<string, { doInst: SignalRoomDO; socks: Set<CfWebSocket> }>();
  let pendingClientWs: WebSocket | null = null;
  let pendingServerWrap: CfWebSocket | null = null;

  const getRoom = (name: string) => {
    let entry = rooms.get(name);
    if (!entry) {
      const socks = new Set<CfWebSocket>();
      const state: CfDurableObjectState = {
        acceptWebSocket: (ws) => void socks.add(ws),
        getWebSockets: () => [...socks],
      };
      const doInst = new SignalRoomDO(state, env, {
        createWebSocketPair: () => {
          const live = pendingClientWs;
          if (!live) throw new Error("Missing live WS");
          let attachment: unknown;
          const wrap: CfWebSocket = {
            send: (d) => {
              if (live.readyState === WebSocket.OPEN) live.send(d);
            },
            close: (code, reason) => {
              if (live.readyState !== WebSocket.CLOSED && live.readyState !== WebSocket.CLOSING)
                live.close(code, reason);
            },
            serializeAttachment: (v) => {
              attachment = structuredClone(v);
            },
            deserializeAttachment: () => attachment,
          };
          pendingServerWrap = wrap;
          return [wrap, wrap];
        },
        createUpgradeResponse: () => new Response(null, { status: 200 }),
      });
      entry = { doInst, socks };
      rooms.set(name, entry);
    }
    return entry;
  };
  const env: CfEnv = {
    SIGNAL_ROOMS: {
      idFromName: (name) => ({ toString: () => name }),
      get: (id) => ({
        fetch: (req) => getRoom(id.toString()).doInst.fetch(req),
      }),
    },
  };

  const wss = new WebSocketServer({ noServer: true });
  const server = createServer((req, res) => {
    void worker
      .fetch(new Request(`http://127.0.0.1${req.url ?? "/"}`, { method: req.method }), env)
      .then(async (r) => {
        res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
        res.end(await r.text());
      });
  });
  server.on("upgrade", (req, socket, head) => {
    const checkReq = new Request(`http://127.0.0.1${req.url ?? "/"}`, {
      method: "GET",
      headers: { upgrade: "websocket", "cf-connecting-ip": "127.0.0.1" },
    });
    wss.handleUpgrade(req, socket, head, (ws) => {
      pendingClientWs = ws;
      pendingServerWrap = null;
      void worker.fetch(checkReq, env).then((resp) => {
        const wrap = pendingServerWrap;
        pendingClientWs = null;
        pendingServerWrap = null;
        if (resp.status !== 200 || !wrap) {
          ws.close(1008, `worker:${resp.status}`);
          return;
        }
        const roomId = (wrap.deserializeAttachment() as { roomId: string }).roomId;
        const { doInst, socks } = getRoom(roomId);
        ws.on("message", (d) => doInst.webSocketMessage(wrap, String(d)));
        ws.on("close", () => {
          socks.delete(wrap);
          doInst.webSocketClose(wrap);
        });
      });
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `ws://127.0.0.1:${port}`,
    httpUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((d) => wss.close(() => d()));
      server.closeAllConnections?.();
      await new Promise<void>((d) => server.close(() => d()));
    },
  };
}

describe("plugins/p2p-webrtc — pure Sans-I/O & security invariants", () => {
  test("thm_pair_v1_* codec, M1 URL control-char rejection, C1 normalizeSignalUrl, L1 fingerprint/peerId binding", () => {
    const ctrl = generateEd25519Identity();
    assert.match(ctrl.fingerprint, /^ed25519:[0-9a-f]{24}$/);
    assert.equal(formatEd25519Fingerprint(ctrl.publicKey), ctrl.fingerprint);
    const roomId = deriveRoomId(ctrl.publicKey);
    assert.match(roomId, /^[0-9a-f]{64}$/);

    // C1: normalizeSignalUrl includes roomId in path/query for Cloudflare Worker routing.
    assert.equal(
      normalizeSignalUrl("wss://signal.usethermite.com", roomId),
      `wss://signal.usethermite.com/signal/${roomId}`,
    );
    assert.equal(
      normalizeSignalUrl("wss://signal.example/v1/signal?x=1", roomId),
      `wss://signal.example/v1/signal/${roomId}?x=1`,
    );
    assert.equal(
      normalizeSignalUrl(`wss://signal.example/signal?roomId=${roomId}`, roomId),
      `wss://signal.example/signal?roomId=${roomId}`,
    );

    // M1: reject CR/LF/control chars & whitespace in URLs before WHATWG URL.parse strips them.
    assert.throws(() => normalizeSignalUrl("wss://signal.example/\r\nfoo", roomId));
    assert.throws(() => normalizeSignalUrl("wss://signal.example/ path", roomId));

    // L1: FP_RE rejects "|" delimiter collision in SDP fingerprint algorithm.
    assert.equal(extractSdpFingerprint("a=fingerprint:sha-256|evil AA:BB:CC"), null);
    assert.equal(extractSdpFingerprint("a=fingerprint:sha-256 aa:bb:cc"), "sha-256:AA:BB:CC");

    const nowSec = 1_800_000_000;
    const payload: PairTokenPayloadV1 = {
      v: 1,
      controlId: "ctrl_a1b2c3d4e5f6",
      controlPubKey: ctrl.publicKey,
      directUrls: ["http://203.0.113.10:8800", "wss://control.example/nats"],
      wgHint: {
        kind: "tailscale",
        tailscaleDns: "http://control-wg.example:8800",
        allowedIp: "198.51.100.1/32",
      },
      signalUrl: "wss://signal.usethermite.com",
      enrollToken: "thm_join_abc123456789",
      expiresAt: nowSec + 900,
    };

    const encoded = encodePairToken(payload);
    assert.ok(encoded.startsWith(PAIR_TOKEN_PREFIX));
    assert.deepEqual(decodePairToken(encoded, { nowSec }), payload);
    assert.throws(() => decodePairToken(encoded, { nowSec: nowSec + 900 }), /expired/i);
    assert.throws(() => decodePairToken("bad_prefix_abc"), /prefix/i);
    assert.throws(() => decodePairToken(`${PAIR_TOKEN_PREFIX}not!valid!b64`), /Malformed/i);
    assert.throws(() => decodePairToken(`${encoded.slice(0, -4)}XXXX`, { nowSec }));
    // M1: CRLF in directUrls / signalUrl rejected by PairTokenPayloadSchema.
    assert.throws(() =>
      encodePairToken({ ...payload, directUrls: ["http://203.0.113.10:8800/\r\nX-Inject: 1"] }),
    );
    assert.throws(() => encodePairToken({ ...payload, signalUrl: "wss://signal.example/\r\nfoo" }));

    const box = sealSignalBox(ctrl.publicKey, { sdp: "v=0\r\n" });
    assert.deepEqual(openSignalBox(ctrl.publicKey, box), { sdp: "v=0\r\n" });
    assert.throws(() => openSignalBox(generateEd25519Identity().publicKey, box));
  });

  test("Noise/Ed25519 handshake binds controlPubKey, DTLS fingerprints, peerId, and pairToken digest", () => {
    const ctrl = generateEd25519Identity();
    const runner = generateEd25519Identity();
    const other = generateEd25519Identity();
    const [fpRunner, fpControl, fpMitm] = [
      "sha-256:AA11BB22CC33",
      "sha-256:DD44EE55FF66",
      "sha-256:998877665544",
    ];

    const init = createNoiseInit({
      identity: runner,
      peerId: "p_runner1",
      localDtlsFp: fpRunner,
      remoteDtlsFp: fpControl,
      pairToken: "thm_pair_v1_signed_tok",
    });
    const resp = respondNoiseHandshake({
      identity: ctrl,
      hello: init.hello,
      localDtlsFp: fpControl,
      remoteDtlsFp: fpRunner,
    });
    assert.equal(resp.pairToken, "thm_pair_v1_signed_tok");
    const runnerKeys = completeNoiseHandshake({
      state: init,
      ack: resp.ack,
      expectedControlPubKey: ctrl.publicKey,
    });
    assert.deepEqual(runnerKeys.initToResp, resp.keys.initToResp);

    // L1 + C2: mutating peerId or pairToken invalidates Runner's Ed25519 signature.
    assert.throws(
      () =>
        respondNoiseHandshake({
          identity: ctrl,
          hello: { ...init.hello, peerId: "p_spoofed" },
          localDtlsFp: fpControl,
          remoteDtlsFp: fpRunner,
        }),
      /Ed25519\/DTLS/i,
    );
    assert.throws(
      () =>
        respondNoiseHandshake({
          identity: ctrl,
          hello: { ...init.hello, pairToken: "thm_pair_v1_tampered" },
          localDtlsFp: fpControl,
          remoteDtlsFp: fpRunner,
        }),
      /Ed25519\/DTLS/i,
    );

    // Pinned controlPubKey mismatch & DTLS MITM refusal.
    assert.throws(
      () =>
        completeNoiseHandshake({
          state: init,
          ack: resp.ack,
          expectedControlPubKey: other.publicKey,
        }),
      /controlPubKey mismatch/i,
    );
    assert.throws(
      () =>
        completeNoiseHandshake({
          state: { ...init, remoteDtlsFp: fpMitm },
          ack: resp.ack,
          expectedControlPubKey: ctrl.publicKey,
        }),
      /Ed25519\/DTLS/i,
    );

    const cRunner = createChannelCipher(runnerKeys.initToResp, runnerKeys.respToInit, 2, "nats");
    const cCtrl = createChannelCipher(resp.keys.respToInit, resp.keys.initToResp, 2, "nats");
    const ct0 = cRunner.encrypt(Buffer.from("PING\r\n"));
    assert.equal(cCtrl.decrypt(ct0).toString("utf8"), "PING\r\n");
    assert.throws(() => cCtrl.decrypt(ct0), /sequence/i);
  });

  test("waterfall order, H4 parseReqHead, M2 bridge allowlists, H6 >16 KiB frame reassembly, H3 wsFactory reconnect, and C3 zero-bare-import UI", async () => {
    const ctrl = generateEd25519Identity();
    const basePayload: PairTokenPayloadV1 = {
      v: 1,
      controlId: "ctrl_waterfall",
      controlPubKey: ctrl.publicKey,
      directUrls: ["http://203.0.113.10:8800"],
      wgHint: { kind: "tailscale", tailscaleDns: "http://control-wg.example:8800" },
      signalUrl: "wss://signal.usethermite.com",
      enrollToken: "thm_join_waterfall123",
      expiresAt: Math.floor(Date.now() / 1000) + 900,
    };

    const r1 = await negotiateTransportWaterfall({
      payload: basePayload,
      via: "auto",
      probeHttp: async (u) => u === "http://203.0.113.10:8800",
      connectWebRtc: async () => {
        throw new Error("should not call WebRTC");
      },
    });
    assert.equal(r1.kind, "direct");

    const r2 = await negotiateTransportWaterfall({
      payload: basePayload,
      via: "auto",
      probeHttp: async (u) => u === "http://control-wg.example:8800",
      connectWebRtc: async () => {
        throw new Error("should not call WebRTC");
      },
    });
    assert.equal(r2.kind, "tailscale");

    await assert.rejects(
      negotiateTransportWaterfall({
        payload: basePayload,
        via: "auto",
        probeHttp: async () => false,
        connectWebRtc: async () => {
          throw new Error("ICE timeout");
        },
      }),
      /Thermite never relays your code or traffic through our servers/i,
    );
    assert.match(formatSymmetricNatDiagnostic("UDP blocked"), /--via tailscale/);

    // H4: strict REQ_HEAD validation rejects non-string method/path & CRLF header injection.
    assert.equal(parseReqHead(Buffer.from('{"method":123,"path":null}')), null);
    assert.equal(
      parseReqHead(
        Buffer.from(
          JSON.stringify({
            method: "GET",
            path: "/v1/health",
            headers: { accept: "a\r\nX-Bad: 1" },
          }),
        ),
      ),
      null,
    );
    assert.deepEqual(
      parseReqHead(Buffer.from(JSON.stringify({ method: "get", path: "/v1/health" }))),
      { method: "GET", path: "/v1/health", headers: {} },
    );

    // M2: reject // protocol-relative paths & query-param pollution on git-http & control-rpc.
    assert.equal(
      isAllowedGitHttpRequest("GET", "/git/sample.git/info/refs?service=git-upload-pack").ok,
      true,
    );
    assert.equal(
      isAllowedGitHttpRequest(
        "GET",
        "/git/sample.git/info/refs?service=git-upload-pack&service=git-receive-pack",
      ).ok,
      false,
    );
    assert.equal(
      isAllowedGitHttpRequest(
        "GET",
        "//evil.example/git/sample.git/info/refs?service=git-upload-pack",
      ).ok,
      false,
    );
    assert.equal(isAllowedGitHttpRequest("POST", "/git/sample.git/git-receive-pack").ok, false);
    assert.equal(isAllowedControlRpcRequest("GET", "//evil.example/v1/health").ok, false);
    assert.equal(isAllowedControlRpcRequest("GET", "/v1/health?pollute=1").ok, false);
    assert.equal(isAllowedControlRpcRequest("GET", "/v1/health").ok, true);
    assert.equal(isAllowedControlRpcRequest("POST", "/v1/machines/preflight").ok, true);
    assert.equal(isAllowedControlRpcRequest("POST", "/v1/machines/enroll").ok, true);
    assert.equal(isAllowedControlRpcRequest("GET", "/v1/runs").ok, false);

    // H6: stream-buffered HTTP-over-DC parser cleanly reassembles a 24 KiB frame split across 16 KiB chunks.
    const bigPayload = Buffer.alloc(24_000, 0x61);
    const bigWire = encodeHttpFrame(42, HTTP_FRAME.REQ_HEAD, bigPayload);
    const parsed: Array<{ streamId: number; kind: number; len: number }> = [];
    const parser = createHttpFrameParser((f) =>
      parsed.push({ streamId: f.streamId, kind: f.kind, len: f.payload.byteLength }),
    );
    parser.push(bigWire.subarray(0, 16_384));
    assert.equal(parsed.length, 0);
    parser.push(bigWire.subarray(16_384));
    assert.deepEqual(parsed, [{ streamId: 42, kind: HTTP_FRAME.REQ_HEAD, len: 24_000 }]);

    // H3: createDataChannelWsFactory invokes fresh-PC reconnect when initial DC closes!
    const mkFakeSession = (id: string) => {
      let msgCb: ((b: Buffer) => void) | null = null;
      let closeCb: (() => void) | null = null;
      let open = true;
      const sent: string[] = [];
      const sess = {
        role: "offerer",
        ready: Promise.resolve({ peerId: id, peerPubKey: "k", fingerprint: "f" }),
        setRemoteDescription() {},
        addRemoteCandidate() {},
        bufferedAmount: () => 0,
        isChannelOpen: () => open,
        send: (_ch, d) => void sent.push(Buffer.from(d).toString("utf8")),
        sendPaced: async () => {},
        onMessage: (_ch, fn) => {
          msgCb = fn;
        },
        onChannelClose: (_ch, fn) => {
          closeCb = fn;
        },
        onBufferedAmountLow() {},
        abort() {},
        close: async () => {
          open = false;
        },
      } as WebRtcPeerSession;
      return {
        sess,
        sent,
        emitMsg: (s: string) => msgCb?.(Buffer.from(s)),
        drop: () => {
          open = false;
          closeCb?.();
        },
      };
    };
    const s1 = mkFakeSession("s1");
    const s2 = mkFakeSession("s2");
    let reconnectCalls = 0;
    const wsFactory = createDataChannelWsFactory(s1.sess, async () => {
      reconnectCalls += 1;
      return s2.sess;
    });
    const first = await wsFactory("wss://p2p.thermite.local/nats", {});
    first.socket.send("FIRST");
    assert.deepEqual(s1.sent, ["FIRST"]);
    s1.drop();
    const second = await wsFactory("wss://p2p.thermite.local/nats", {});
    assert.equal(reconnectCalls, 1);
    second.socket.send("SECOND");
    assert.deepEqual(s2.sent, ["SECOND"]);

    // C3: manifest validates under PluginManifestSchema, declares compute.add_machine & uiEntry, and ui/client.mjs has ZERO bare imports & runs in Node!
    const parsedManifest = PluginManifestSchema.parse(P2P_WEBRTC_MANIFEST);
    assert.equal(
      parsedManifest.extensions["com.usethermite"].uiEntry,
      "/v1/plugins/p2p-webrtc/ui.js",
    );
    assert.deepEqual(parsedManifest.extensions["com.usethermite"].uiSlots, [
      "setup.section",
      "compute.add_machine",
    ]);
    const clientJs = await readFile(new URL("../ui/client.mjs", import.meta.url), "utf8");
    assert.equal(
      /^\s*import\s/m.test(clientJs),
      false,
      "ui/client.mjs must contain zero bare imports",
    );
    const uiMod = (await import("../ui/client.mjs")) as {
      registerP2pWebrtcUi: (rt: unknown) => () => void;
    };
    const slots: Array<{ id: string; slot: string }> = [];
    const unreg = uiMod.registerP2pWebrtcUi({
      React: { createElement: () => null },
      magnesium: { parts: {} },
      registerSlot(spec: { id: string; slot: string }) {
        slots.push(spec);
        return () => {
          const i = slots.indexOf(spec);
          if (i >= 0) slots.splice(i, 1);
        };
      },
    });
    assert.deepEqual(
      slots.map((s) => `${s.slot}:${s.id}`),
      ["setup.section:p2p-runners", "compute.add_machine:p2p-webrtc-add-machine"],
    );
    unreg();
    assert.equal(slots.length, 0);

    // H5: attachControlBridges caps concurrent HTTP streams at 16 and returns HTTP 429 on overflow!
    const sentFrames: Buffer[] = [];
    const handlers: Record<string, (buf: Buffer) => void> = {};
    const fakeBridgeSession = {
      ready: new Promise(() => {}),
      isChannelOpen: () => true,
      bufferedAmount: () => 0,
      onMessage: (ch: string, fn: (buf: Buffer) => void) => {
        handlers[ch] = fn;
      },
      onChannelClose: () => {},
      onBufferedAmountLow: () => {},
      sendPaced: async (_ch: string, data: Buffer) => {
        sentFrames.push(data);
      },
    } as unknown as WebRtcPeerSession;
    const bridge = attachControlBridges(fakeBridgeSession, { localUrl: "http://127.0.0.1:1" });
    for (let id = 1; id <= 17; id += 1) {
      handlers["control-rpc"]?.(
        encodeHttpFrame(
          id,
          HTTP_FRAME.REQ_HEAD,
          Buffer.from('{"method":"GET","path":"/v1/health"}'),
        ),
      );
    }
    await new Promise((r) => setTimeout(r, 10));
    const head17 = sentFrames.find(
      (b) => b.length >= 9 && b.readUInt32BE(0) === 17 && b[4] === HTTP_FRAME.RES_HEAD,
    );
    assert.ok(head17, "17th concurrent HTTP stream must receive HTTP 429 RES_HEAD");
    assert.equal(JSON.parse(head17.subarray(9).toString("utf8")).status, 429);
    bridge.close();
  });

  test("L2: pairRunner / joinWithPairToken / autoNegotiateAndJoin wires tailscaleAuthKeyFile before overlay probe", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-p2p-ts-key-"));
    try {
      const ctrl = generateEd25519Identity();
      const token = encodePairToken({
        v: 1,
        controlId: "ctrl_ts_key",
        controlPubKey: ctrl.publicKey,
        directUrls: ["http://203.0.113.10:8800"],
        wgHint: { kind: "tailscale", tailscaleDns: "http://control-wg.example:8800" },
        signalUrl: "wss://signal.usethermite.com",
        enrollToken: "thm_join_ts_key_test",
        expiresAt: Math.floor(Date.now() / 1000) + 900,
      });

      const keyPath = join(dir, "ts-auth.key");
      const canary = "CANARY_AUTHKEY_CONTENT_NEVER_LEAK";
      await writeFile(keyPath, `${canary}\n`, { mode: 0o600 });
      await chmod(keyPath, 0o600);

      // 1. via="tailscale" invokes tailscaleBringUp BEFORE probing Tailscale overlay & forwards path cleanly.
      const events: string[] = [];
      const joinedCalls: Record<string, unknown>[] = [];
      const tsRes = await pairRunner({
        pair: token,
        via: "tailscale",
        tailscaleAuthKeyFile: keyPath,
        configDir: join(dir, "cfg-ts"),
        skipService: true,
        tailscaleBringUp: async (p) => {
          events.push(`bringUp:${p}`);
        },
        ctx: {
          io: {
            env: {},
            fetch: (async (url: string | URL | Request) => {
              const u = String(url);
              events.push(`probe:${u}`);
              if (u === "http://control-wg.example:8800/v1/health") {
                return new Response(JSON.stringify({ ok: true }), { status: 200 });
              }
              return new Response("no", { status: 503 });
            }) as typeof fetch,
            joinMachine: async (opts) => {
              joinedCalls.push(opts);
              return { machineId: "m_ts_1" };
            },
          },
        },
      });
      assert.deepEqual(events, [
        `bringUp:${keyPath}`,
        "probe:http://control-wg.example:8800/v1/health",
      ]);
      assert.equal((tsRes.data as { transport?: string }).transport, "Tailscale");
      assert.equal(joinedCalls[0]?.controlUrl, "http://control-wg.example:8800");

      // 2. via="auto" with unreachable direct URL runs tailscaleBringUp before Tailscale probe,
      //    while via="direct" skips tailscaleBringUp completely.
      const autoEvents: string[] = [];
      const autoRes = await joinWithPairToken({
        pair: token,
        via: "auto",
        tailscaleAuthKeyFile: keyPath,
        configDir: join(dir, "cfg-auto"),
        skipService: true,
        loadPluginModule: async (slug) => {
          autoEvents.push(`load:${slug}`);
          return {
            bringUpTailscaleWithAuthKeyFile: async (p: string) => {
              autoEvents.push(`pluginBringUp:${p}`);
            },
          };
        },
        ctx: {
          io: {
            env: {},
            fetch: (async (url: string | URL | Request) => {
              const u = String(url);
              autoEvents.push(`probe:${u}`);
              if (u === "http://control-wg.example:8800/v1/health") {
                return new Response(JSON.stringify({ ok: true }), { status: 200 });
              }
              return new Response("down", { status: 503 });
            }) as typeof fetch,
            joinMachine: async () => ({ machineId: "m_auto_ts" }),
          },
        },
      });
      assert.deepEqual(autoEvents, [
        "probe:http://203.0.113.10:8800/v1/health",
        "load:net-wireguard",
        `pluginBringUp:${keyPath}`,
        "probe:http://control-wg.example:8800/v1/health",
      ]);
      assert.equal((autoRes.data as { transport?: string }).transport, "Tailscale");

      let directBringUpCalled = false;
      const directRes = await autoNegotiateAndJoin({
        pair: token,
        via: "direct",
        tailscaleAuthKeyFile: keyPath,
        configDir: join(dir, "cfg-direct"),
        skipService: true,
        tailscaleBringUp: async () => {
          directBringUpCalled = true;
        },
        ctx: {
          io: {
            env: {},
            fetch: (async (url: string | URL | Request) => {
              if (String(url) === "http://203.0.113.10:8800/v1/health") {
                return new Response(JSON.stringify({ ok: true }), { status: 200 });
              }
              return new Response("no", { status: 503 });
            }) as typeof fetch,
            joinMachine: async () => ({ machineId: "m_direct_1" }),
          },
        },
      });
      assert.equal(directBringUpCalled, false);
      assert.equal((directRes.data as { transport?: string }).transport, "Direct NATS");

      // 3. Missing net-wireguard plugin prints actionable diagnostic and never leaks key file contents.
      const emptyPluginsDir = join(dir, "empty-plugins");
      await mkdir(emptyPluginsDir, { recursive: true });
      const stderrLines: string[] = [];
      await assert.rejects(
        autoNegotiateAndJoin({
          pair: token,
          via: "tailscale",
          tailscaleAuthKeyFile: keyPath,
          configDir: join(dir, "cfg-missing"),
          skipService: true,
          ctx: {
            io: {
              env: { THERMITE_PLUGINS_DIR: emptyPluginsDir },
              stderr: (s) => void stderrLines.push(s),
              fetch: (async () => new Response("no", { status: 503 })) as typeof fetch,
              joinMachine: async () => ({ machineId: "unreachable" }),
            },
          },
        }),
        /Control unreachable over tailscale/i,
      );
      const diagText = stderrLines.join("");
      assert.match(diagText, /net-wireguard/);
      assert.match(diagText, /tailscale up --auth-key=file:/);
      assert.equal(diagText.includes(canary), false, "Must never leak auth key file contents");

      // Diagnostic sanitizes flag-like or control-char paths to <0600-path>.
      assert.match(
        formatMissingTailscalePluginDiagnostic("--accept-dns=false"),
        /--auth-key=file:<0600-path>/,
      );
      assert.match(
        formatMissingTailscalePluginDiagnostic("/etc/thermite/ts.key\n--bad"),
        /--auth-key=file:<0600-path>/,
      );

      // 4. Real dynamic loadRunnerPluginModule("net-wireguard") forwards path to bringUpTailscaleWithAuthKeyFile
      //    (0644 permissions rejected by net-wireguard without ever leaking file contents).
      const looseKeyPath = join(dir, "loose-ts.key");
      await writeFile(looseKeyPath, `${canary}\n`, { mode: 0o644 });
      await chmod(looseKeyPath, 0o644);
      let realErr: unknown;
      try {
        await autoNegotiateAndJoin({
          pair: token,
          via: "tailscale",
          tailscaleAuthKeyFile: looseKeyPath,
          configDir: join(dir, "cfg-real-wg"),
          skipService: true,
          ctx: {
            io: {
              env: {},
              fetch: (async () => new Response("no", { status: 503 })) as typeof fetch,
              joinMachine: async () => ({ machineId: "unreachable" }),
            },
          },
        });
      } catch (e) {
        realErr = e;
      }
      assert.ok(realErr instanceof Error, "Expected net-wireguard 0644 validation rejection");
      assert.match(realErr.message, /0600/);
      assert.equal(realErr.message.includes(canary), false, "Must never leak key file contents");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("plugins/p2p-webrtc — Door authz, C1/C2/C3/H2/H3/H4/H6/H7 & LIVE node-datachannel E2E", () => {
  test("CF Worker SignalRoomDO E2E (C1), C2 pair-token admission, C3 /ui.js route, H2 anti-DoS, H4 malformed REQ_HEAD, H6 >16 KiB frame, H7 endpoint clear, and 0 B signaling after ICE", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-p2p-e2e-"));
    const reposDir = join(dir, "repos");
    await mkdir(reposDir, { recursive: true });
    const { commitSha, bigBlob } = await createSampleBareRepo(reposDir, "sample");

    const relay = await startSignalRelayServer({ host: "127.0.0.1", port: 0 });
    const cfRelay = await startCfWorkerRelayBridge();
    const natsSrv = await startMockNatsWsServer();
    const sql = await createTestPgSql();
    const bus = createTestBus();

    const ownerGrant = {
      id: "g_p2p_plugin",
      label: "p2p-plugin",
      principalKind: "owner_session" as const,
      grantedBy: "test",
      capabilities: ["*"] as const,
    };

    // Match runtime.ts: proxy pluginHost delegates routes/actions/plugins to hostTarget bound to srv.url!
    let hostTarget: ReturnType<typeof createPluginHost> | null = null;
    const hostProxy = new Proxy({} as ReturnType<typeof createPluginHost>, {
      get(_t, prop) {
        if (!hostTarget) return prop === "routes" || prop === "sockets" ? new Map() : undefined;
        return Reflect.get(hostTarget, prop);
      },
    });
    const srv = await createControlServer({
      sql,
      bus,
      pluginHost: hostProxy,
      reposDir,
      natsWsUpstreamUrl: natsSrv.url,
      port: 0,
      secretKeyPath: join(dir, "secret.key"),
      natsUrl: "nats://127.0.0.1:4222",
      noAuthLoopback: false,
    });
    hostTarget = createPluginHost({
      thermiteVersion: "1.0.0",
      localUrl: srv.url,
      callAction: async (name, input, grant) =>
        srv.door.execute(name, input, {
          principalId: "plugin:p2p-webrtc",
          grant,
          nowMs: Date.now(),
        }),
      registerPluginActions: (p, b) => srv.door.registerPluginActions(p, b),
      unregisterPluginActions: (p) => srv.door.unregisterPluginActions(p),
    });

    const pluginSql = await createPluginSql(sql, "p2p-webrtc");
    let runnerSession: WebRtcPeerSession | null = null;
    let proxy: Awaited<ReturnType<typeof startLoopbackHttpProxy>> | null = null;

    try {
      await hostTarget.load({
        ...createP2pWebrtcPlugin({
          signalingUrl: relay.url,
          bindAddress: "127.0.0.1",
          disableOverlayProbe: true,
        }),
        sql: pluginSql,
        pluginGrant: ownerGrant,
      });

      // C3: Verify Control serves /v1/plugins/p2p-webrtc/ui.js with JS content-type & zero bare imports!
      const uiRes = await fetch(`${srv.url}/v1/plugins/p2p-webrtc/ui.js`);
      assert.equal(uiRes.status, 200);
      assert.match(uiRes.headers.get("content-type") ?? "", /text\/javascript/);
      assert.equal(uiRes.headers.get("cache-control"), "no-store");
      const uiJs = await uiRes.text();
      assert.ok(uiJs.includes("registerP2pWebrtcUi"));
      assert.equal(/^\s*import\s/m.test(uiJs), false);

      // Bootstrap owner & obtain Bearer token
      assert.equal(
        (
          await reqJson(`${srv.url}/v1/auth/bootstrap`, "POST", {
            username: "owner",
            password: "super-strong-password",
          })
        ).status,
        201,
      );
      const loginRes = await fetch(`${srv.url}/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "owner", password: "super-strong-password" }),
      });
      const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const client = createThermiteClient({ baseUrl: srv.url, headers: { cookie } });
      const ownerTok = await client.call("tokens.create", {
        label: "p2p-e2e-owner",
        principalKind: "owner_session",
        profile: "owner",
      });
      const authHdr = { authorization: `Bearer ${ownerTok.token}` };

      // C3 E2E: plugins.list surfaces uiEntry="/v1/plugins/p2p-webrtc/ui.js?v=1.0.0" for our loaded plugin!
      const listedPlugins = await client.call("plugins.list", {});
      const p2pEntry = listedPlugins.plugins.find((p) => p.name === "p2p-webrtc");
      assert.equal(p2pEntry?.uiEntry, "/v1/plugins/p2p-webrtc/ui.js?v=1.0.0");

      // 1. viaWebPairing + internal callers authz (REST + POST /mcp)
      const wpHdr = { ...authHdr, "x-thermite-web-pairing": "1" };
      assert.equal(
        (await reqJson(`${srv.url}/v1/p2p/status`, "GET", undefined, wpHdr)).status,
        200,
      );
      assert.equal((await reqJson(`${srv.url}/v1/p2p/peers`, "GET", undefined, wpHdr)).status, 200);
      for (const [m, p, b] of [
        ["POST", "/v1/p2p/pair-tokens", { label: "blocked-wp" }],
        ["PATCH", "/v1/p2p/network", { signalingUrl: relay.url }],
        ["DELETE", "/v1/p2p/peers/peer-x", undefined],
      ] as const) {
        const r = await reqJson(`${srv.url}${p}`, m, b, wpHdr);
        assert.equal(r.status, 403);
      }
      const mcpBlocked = await reqJson(
        `${srv.url}/mcp`,
        "POST",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "p2p_create_pair_token", arguments: { label: "wp-mcp" } },
        },
        wpHdr,
      );
      assert.equal((mcpBlocked.body.error as { code?: number })?.code, -32003);
      assert.equal(
        (
          await reqJson(`${srv.url}/v1/p2p/status`, "GET", undefined, {
            ...authHdr,
            "x-thermite-internal-role": "run_worker",
          })
        ).status,
        403,
      );

      // 2. M1 + H7: reject CRLF URLs; save & CLEAR Control endpoints cleanly with null / ""!
      assert.equal(
        (
          await reqJson(
            `${srv.url}/v1/p2p/network`,
            "PATCH",
            { signalingUrl: "wss://signal.example/\r\nX-Inject: 1" },
            authHdr,
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await reqJson(
            `${srv.url}/v1/p2p/network`,
            "PATCH",
            {
              endpoints: {
                lanUrl: "http://203.0.113.10:8800",
                publicUrl: "https://control.example",
                includeLocalhost: true,
              },
              signalingUrl: relay.url,
            },
            authHdr,
          )
        ).status,
        200,
      );
      // H7: clear publicUrl with null & lanUrl with ""
      const cleared = await reqJson(
        `${srv.url}/v1/p2p/network`,
        "PATCH",
        { endpoints: { lanUrl: "", publicUrl: null } },
        authHdr,
      );
      assert.equal(cleared.status, 200);
      assert.equal((cleared.body.endpoints as Record<string, unknown>).lanUrl, undefined);
      assert.equal((cleared.body.endpoints as Record<string, unknown>).publicUrl, undefined);
      // Restore lanUrl for token minting
      await reqJson(
        `${srv.url}/v1/p2p/network`,
        "PATCH",
        { endpoints: { lanUrl: "http://203.0.113.10:8800", includeLocalhost: true } },
        authHdr,
      );

      // 3. Mint pair token & wait for Control signaling registration
      const pairRes = await reqJson(
        `${srv.url}/v1/p2p/pair-tokens`,
        "POST",
        { label: "gpu-p2p-01" },
        authHdr,
      );
      assert.equal(pairRes.status, 200);
      const pairToken = String(pairRes.body.pairToken);
      const decoded = decodePairToken(pairToken);
      await waitFor(
        async () =>
          (await reqJson(`${srv.url}/v1/p2p/status`, "GET", undefined, authHdr)).body
            .signalingConnected === true,
      );

      // 4. C2 REGRESSION: Unknown Ed25519 key with NO pairToken, bogus pairToken, OR EXPIRED pairToken MUST be rejected!
      const expRes = await reqJson(
        `${srv.url}/v1/p2p/pair-tokens`,
        "POST",
        { label: "expired-peer" },
        authHdr,
      );
      assert.equal(expRes.status, 200);
      const expiredPairToken = String(expRes.body.pairToken);
      await sql`UPDATE plugin_p2p_webrtc.pair_tokens SET expires_at = NOW() - INTERVAL '1 minute' WHERE label = ${"expired-peer"}`;
      const rogueIdentity = generateEd25519Identity();
      await assert.rejects(
        connectWebRtcOverSignal({
          signalUrl: decoded.signalUrl,
          controlPubKey: decoded.controlPubKey,
          identity: rogueIdentity,
          peerId: "rogue_no_tok",
          bindAddress: "127.0.0.1",
          iceTimeoutMs: 3_000,
        }),
      );
      await assert.rejects(
        connectWebRtcOverSignal({
          signalUrl: decoded.signalUrl,
          controlPubKey: decoded.controlPubKey,
          identity: rogueIdentity,
          peerId: "rogue_bad_tok",
          pairToken: "thm_pair_v1_bogus_forged_token",
          bindAddress: "127.0.0.1",
          iceTimeoutMs: 3_000,
        }),
      );
      await assert.rejects(
        connectWebRtcOverSignal({
          signalUrl: decoded.signalUrl,
          controlPubKey: decoded.controlPubKey,
          identity: rogueIdentity,
          peerId: "rogue_expired_tok",
          pairToken: expiredPairToken,
          bindAddress: "127.0.0.1",
          iceTimeoutMs: 3_000,
        }),
      );
      // Confirm rogue key was NEVER inserted into plugin_p2p_webrtc.peers!
      const peersAfterRogue = await reqJson(`${srv.url}/v1/p2p/peers`, "GET", undefined, authHdr);
      assert.equal((peersAfterRogue.body.peers as unknown[]).length, 0);

      // 5. Valid pairToken succeeds ONCE over real node-datachannel WebRTC P2P!
      const runnerIdentity = generateEd25519Identity();
      runnerSession = await connectWebRtcOverSignal({
        signalUrl: decoded.signalUrl,
        controlPubKey: decoded.controlPubKey,
        identity: runnerIdentity,
        peerId: "runner_e2e_1",
        pairToken,
        bindAddress: "127.0.0.1",
        iceTimeoutMs: 10_000,
      });

      // C2 REGRESSION: Replaying the ALREADY-CONSUMED pairToken with a 2nd unknown key MUST FAIL!
      const replayIdentity = generateEd25519Identity();
      await assert.rejects(
        connectWebRtcOverSignal({
          signalUrl: decoded.signalUrl,
          controlPubKey: decoded.controlPubKey,
          identity: replayIdentity,
          peerId: "replay_attacker",
          pairToken,
          bindAddress: "127.0.0.1",
          iceTimeoutMs: 3_000,
        }),
      );

      // H2 REGRESSION: Forged signaling offer reusing victim's `from` peerId MUST NOT disconnect victim!
      const roomId = deriveRoomId(decoded.controlPubKey);
      const attackerWs = new WebSocket(normalizeSignalUrl(decoded.signalUrl, roomId));
      await new Promise<void>((ok) => attackerWs.once("open", ok));
      attackerWs.send(
        JSON.stringify({ type: "register", roomId, role: "peer", peerId: "runner_e2e_1" }),
      );
      await new Promise<void>((ok) => attackerWs.once("message", () => ok()));
      attackerWs.send(
        JSON.stringify({
          type: "offer",
          roomId,
          from: "runner_e2e_1",
          to: "control",
          payload: sealSignalBox(decoded.controlPubKey, { sdp: "v=0\r\n" }),
        }),
      );
      await new Promise((r) => setTimeout(r, 80));
      attackerWs.close();
      assert.equal(runnerSession.isChannelOpen("nats"), true, "Victim session must remain open");

      // Snapshot relay stats AFTER signaling closed for zero-data-relay proof!
      await waitFor(() => relay.stats().activeConnections <= 1);
      await new Promise((r) => setTimeout(r, 40));
      const signalBeforeData = relay.stats();

      // 6. Real @nats-io/nats-core over `nats` DC + control-rpc + real Git fetch + H4 malformed REQ_HEAD!
      const runnerNkey = createUser();
      const runnerBus = await createNatsRunnerBus({
        machineId: "m_p2p_live",
        natsUrl: "tls://127.0.0.1:1",
        seed: new TextDecoder().decode(runnerNkey.getSeed()),
        wsFactory: createDataChannelWsFactory(runnerSession),
        transportLabel: "WebRTC P2P",
        connectTimeoutMs: 5_000,
      });
      await runnerBus.publishHeartbeat({
        machineId: "m_p2p_live",
        devices: [{ id: "cpu0", drained: true }],
        activeJobs: [],
        at: Date.now(),
      });
      await waitFor(() => natsSrv.frames.join("").includes('"transport":"WebRTC P2P"'));
      await runnerBus.close();

      // H4 LIVE TEST: Send malformed REQ_HEAD directly over control-rpc — Control must NOT crash!
      await runnerSession.sendPaced(
        "control-rpc",
        encodeHttpFrame(9999, HTTP_FRAME.REQ_HEAD, Buffer.from('{"method":123,"path":null}')),
      );
      await runnerSession.sendPaced("control-rpc", encodeHttpFrame(9999, HTTP_FRAME.REQ_END));

      proxy = await startLoopbackHttpProxy(runnerSession, { enableControlRpc: true });
      assert.equal((await reqJson(`${proxy.url}/v1/health`, "GET")).status, 200);
      assert.equal(
        (
          await reqJson(`${proxy.url}/v1/machines/preflight`, "POST", {
            token: decoded.enrollToken,
          })
        ).status,
        200,
      );
      const enrolled = await reqJson(`${proxy.url}/v1/machines/enroll`, "POST", {
        token: decoded.enrollToken,
        publicKey: runnerNkey.getPublicKey(),
        name: "p2p-live-node",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu0", kind: "cpu", name: "CPU" }],
      });
      assert.equal(enrolled.status, 200);
      const enrolledMachineId = String(enrolled.body.machineId);
      assert.equal((await reqJson(`${proxy.url}/v1/runs`, "GET")).status, 403);

      // Real Git fetch over git-http DC + git-receive-pack blocked (403)
      const gitToken = srv.jobTokens.issue({
        jobId: "job-p2p-git",
        machineId: enrolledMachineId,
        repoId: "sample",
      });
      const checkoutDir = join(dir, "checkout");
      await mkdir(checkoutDir, { recursive: true });
      const fetched = await fetchCommitFromControl({
        repoUrl: `${proxy.url}/git/sample.git`,
        commitRef: commitSha,
        jobToken: gitToken,
        targetDir: checkoutDir,
      });
      assert.equal(fetched.commitSha, commitSha);
      assert.equal(await readFile(join(checkoutDir, "hello.txt"), "utf8"), "p2p-webrtc-git-ok\n");
      assert.deepEqual(await readFile(join(checkoutDir, "payload.bin")), bigBlob);
      assert.equal(
        (
          await fetch(`${proxy.url}/git/sample.git/git-receive-pack`, {
            method: "POST",
            headers: { authorization: `Bearer ${gitToken}` },
            body: "0000",
          })
        ).status,
        403,
      );

      // ZERO-DATA-RELAY PROOF: 0 signaling messages/bytes during ALL NATS, RPC, and Git transfers!
      const signalAfterData = relay.stats();
      assert.equal(signalAfterData.relayedMessages, signalBeforeData.relayedMessages);
      assert.equal(signalAfterData.relayedBytes, signalBeforeData.relayedBytes);

      // H3 LIVE TEST: closing the session causes subsequent proxy calls to fail cleanly (502) without hanging!
      await runnerSession.close(false);
      runnerSession = null;
      assert.equal((await fetch(`${proxy.url}/v1/health`)).status, 502);
      await proxy.close();
      proxy = null;

      // 7. C2 + C1 LIVE TEST: switch Control to Cloudflare Worker + SignalRoomDO relay (`cfRelay`)
      //    and verify already-enrolled runner reconnects via KEY-ONLY Noise/Ed25519 (NO pairToken)!
      assert.equal(
        (
          await reqJson(
            `${srv.url}/v1/p2p/network`,
            "PATCH",
            { signalingUrl: cfRelay.baseUrl },
            authHdr,
          )
        ).status,
        200,
      );
      await waitFor(
        async () =>
          (await reqJson(`${srv.url}/v1/p2p/status`, "GET", undefined, authHdr)).body
            .signalingConnected === true,
      );
      // Confirm CF Worker rejects bare /signal without roomId (proving our URL includes roomId!)
      const bareCfRes = await fetch(`${cfRelay.httpUrl}/signal`);
      assert.equal(bareCfRes.status, 426);

      const keyOnlySession = await connectWebRtcOverSignal({
        signalUrl: cfRelay.baseUrl,
        controlPubKey: decoded.controlPubKey,
        identity: runnerIdentity,
        peerId: "runner_cf_reconnect",
        bindAddress: "127.0.0.1",
        iceTimeoutMs: 10_000,
      });
      assert.equal(keyOnlySession.isChannelOpen("nats"), true);
      await keyOnlySession.close(false);

      // 8. Revoke peer -> revoked key rejected AND fresh key with no pairToken cannot bypass revoke!
      const peersRes = await reqJson(`${srv.url}/v1/p2p/peers`, "GET", undefined, authHdr);
      const enrolledPeer = (
        peersRes.body.peers as Array<{ peerId: string; fingerprint: string; machineId?: string }>
      ).find((p) => p.fingerprint === runnerIdentity.fingerprint);
      assert.ok(enrolledPeer);
      assert.equal(enrolledPeer.machineId, enrolledMachineId);
      assert.equal(JSON.stringify(peersRes.body).includes(pairToken), false);

      assert.equal(
        (
          await reqJson(
            `${srv.url}/v1/p2p/peers/${enrolledPeer.peerId}`,
            "DELETE",
            undefined,
            authHdr,
          )
        ).status,
        200,
      );
      await assert.rejects(
        connectWebRtcOverSignal({
          signalUrl: cfRelay.baseUrl,
          controlPubKey: decoded.controlPubKey,
          identity: runnerIdentity,
          peerId: "revoked_retry",
          bindAddress: "127.0.0.1",
          iceTimeoutMs: 3_000,
        }),
      );
      await assert.rejects(
        connectWebRtcOverSignal({
          signalUrl: cfRelay.baseUrl,
          controlPubKey: decoded.controlPubKey,
          identity: generateEd25519Identity(),
          peerId: "bypass_attempt_fresh_key",
          bindAddress: "127.0.0.1",
          iceTimeoutMs: 3_000,
        }),
      );

      // 9. H3: createRunnerTransport preserves chosen.controlUrl on Direct path + loadRunnerPluginModule works!
      const loaded = await loadRunnerPluginModule("p2p-webrtc");
      assert.ok(loaded && typeof loaded.createRunnerTransport === "function");
      const directTransport = await createRunnerTransport({
        controlUrl: "http://127.0.0.1:1",
        machineId: "m_direct_boot",
        config: {
          mode: "auto",
          controlId: decoded.controlId,
          controlPubKey: decoded.controlPubKey,
          signalUrl: cfRelay.baseUrl,
          directUrls: [srv.url],
        },
      });
      assert.equal(directTransport.transportLabel, "Direct NATS");
      assert.equal(directTransport.loopbackControlUrl, srv.url);
      assert.equal(directTransport.forceControlGitProxy, true);
      await directTransport.close();
    } finally {
      await proxy?.close();
      await runnerSession?.close(true);
      if (hostTarget.getPlugin("p2p-webrtc")) await hostTarget.unload("p2p-webrtc");
      assert.equal(getActivePeerCount(), 0, "All PeerConnections must be closed on unload");
      await srv.close();
      await natsSrv.close();
      await cfRelay.close();
      await relay.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("surfaces control_offline directly instead of misreporting symmetric NAT", async () => {
    const relay = await startSignalRelayServer({ host: "127.0.0.1", port: 0 });
    try {
      const ctrlId = generateEd25519Identity();
      const peerId = generateEd25519Identity();
      // Control secret is deterministic for the same persisted identity so restarts replace stale slots.
      assert.equal(
        deriveControlSecret(ctrlId.privateKeyB64),
        deriveControlSecret(ctrlId.privateKeyB64),
      );
      assert.notEqual(
        deriveControlSecret(ctrlId.privateKeyB64),
        deriveControlSecret(peerId.privateKeyB64),
      );
      await assert.rejects(
        negotiateTransportWaterfall({
          payload: {
            v: 1,
            controlId: "ctrl_offline_test",
            controlPubKey: ctrlId.publicKey,
            directUrls: [],
            signalUrl: relay.url,
            enrollToken: "thm_join_test_offline",
            expiresAt: Math.floor(Date.now() / 1000) + 600,
          },
          via: "webrtc",
          connectWebRtc: () =>
            connectWebRtcOverSignal({
              signalUrl: relay.url,
              controlPubKey: ctrlId.publicKey,
              identity: peerId,
              peerId: "runner_offline_test",
              bindAddress: "127.0.0.1",
              iceTimeoutMs: 5_000,
            }),
        }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /control_offline/i);
          assert.doesNotMatch(err.message, /symmetric NAT/i);
          return true;
        },
      );
    } finally {
      await relay.close();
    }
  });

  test("Track A (A1/A2/A3/A6): probe timeouts & real error hints, dual tailscale+wireguard hints, single-probe natsUrl reuse, container IP split, and UDP port range", async () => {
    // A1: default timeouts are 3s direct / 6s overlay
    assert.equal(DEFAULT_DIRECT_TIMEOUT_MS, 3_000);
    assert.equal(DEFAULT_OVERLAY_TIMEOUT_MS, 6_000);

    const id = generateEd25519Identity();
    const basePayload: PairTokenPayloadV1 = {
      v: 1,
      controlId: "ctrl_track_a",
      controlPubKey: id.publicKey,
      directUrls: ["https://control.example:8800"],
      wgHint: {
        kind: "tailscale",
        tailscaleDns: "https://control-ts.example",
        allowedIp: "http://198.51.100.1:8800",
      },
      signalUrl: "wss://signal.example",
      enrollToken: "thm_join_track_a",
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    };

    const seenTimeouts: Array<{ url: string; timeoutMs: number }> = [];
    await assert.rejects(
      negotiateTransportWaterfall({
        payload: basePayload,
        via: "auto",
        probeHealth: async (url, timeoutMs) => {
          seenTimeouts.push({ url, timeoutMs });
          if (url.includes("control-ts")) {
            return {
              ok: false,
              elapsedMs: 12,
              code: "ENOTFOUND",
              reason: "getaddrinfo ENOTFOUND control-ts.example",
            };
          }
          if (url.includes("198.51.100.1")) {
            return { ok: false, elapsedMs: 6_000, code: "TIMEOUT", reason: "aborted" };
          }
          return { ok: false, elapsedMs: 8, code: "ECONNREFUSED", reason: "connect ECONNREFUSED" };
        },
        connectWebRtc: async () => {
          throw new Error("ICE failed");
        },
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Prior direct\/overlay attempts:/);
        assert.match(err.message, /ECONNREFUSED/);
        assert.match(err.message, /ENOTFOUND/);
        assert.match(err.message, /MagicDNS and ACL tags/);
        assert.match(err.message, /TIMEOUT/);
        return true;
      },
    );
    assert.deepEqual(seenTimeouts, [
      { url: "https://control.example:8800", timeoutMs: 3_000 },
      { url: "https://control-ts.example", timeoutMs: 6_000 },
      { url: "http://198.51.100.1:8800", timeoutMs: 6_000 },
    ]);

    // A1: probeHealthInfo classifies HTTP 502, TLS cert errors, and nested cause ENOTFOUND
    const res502 = await probeHealthInfo(
      "https://proxy.example",
      2_000,
      (async () =>
        new Response("bad gateway", { status: 502, statusText: "Bad Gateway" })) as typeof fetch,
    );
    assert.equal(res502.ok, false);
    assert.equal(res502.status, 502);
    assert.match(
      formatProbeDiagnostics([{ transport: "direct", url: "https://proxy.example", ...res502 }]),
      /HTTP 502[\s\S]*reverse proxy/,
    );

    const resTls = await probeHealthInfo("https://tls.example", 2_000, (async () => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }),
      });
    }) as typeof fetch);
    assert.equal(resTls.ok, false);
    assert.equal(resTls.code, "CERT_HAS_EXPIRED");
    assert.match(
      formatProbeDiagnostics([{ transport: "direct", url: "https://tls.example", ...resTls }]),
      /TLS verification failed/,
    );

    // A1: --via tailscale with missing tailscaleDns gives explicit actionable guidance
    await assert.rejects(
      negotiateTransportWaterfall({
        payload: { ...basePayload, wgHint: undefined },
        via: "tailscale",
      }),
      /no tailscale Control address was included in the pair token/i,
    );

    // A1: createRunnerTransport reuses winning probe's natsUrl without a second /v1/health request
    let healthHits = 0;
    const srv = createServer((req, res) => {
      if (req.url === "/v1/health") {
        healthHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, natsUrl: "nats://127.0.0.1:4222" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    try {
      const addr = srv.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      const active = await createRunnerTransport({
        controlUrl: baseUrl,
        config: {
          mode: "direct",
          controlId: "ctrl_single_probe",
          controlPubKey: id.publicKey,
          signalUrl: "wss://signal.example",
          directUrls: [baseUrl],
        },
      });
      assert.equal(active.transportLabel, "Direct NATS");
      assert.equal(active.loopbackControlUrl, baseUrl);
      assert.equal(active.natsUrlOverride, "nats://127.0.0.1:4222");
      assert.equal(healthHits, 1, "must reuse winning probe natsUrl without duplicate re-probe");
      await active.close();
    } finally {
      await new Promise<void>((ok) => srv.close(() => ok()));
    }

    // A2: directAndHint preserves BOTH tailscaleUrl and wireguardUrl simultaneously
    const both = directAndHint(
      {
        lanUrl: "http://203.0.113.10:8800",
        tailscaleUrl: "https://control-ts.example",
        wireguardUrl: "http://198.51.100.1:8800",
      },
      "http://127.0.0.1:8800",
    );
    assert.deepEqual(both.wgHint, {
      kind: "tailscale",
      tailscaleDns: "https://control-ts.example",
      allowedIp: "http://198.51.100.1:8800",
    });

    // A6: detectLocalEndpoints separates containerBridgeUrls from lanUrls when inContainer=true
    const fakeIfaces = () =>
      ({
        eth0: [
          {
            address: "198.51.100.42",
            family: "IPv4" as const,
            internal: false,
          },
        ],
      }) as unknown as ReturnType<typeof import("node:os").networkInterfaces>;
    assert.equal(
      isContainerEnvironment({ existsSyncImpl: (p) => p === "/run/.containerenv", env: {} }),
      true,
    );
    assert.equal(isContainerEnvironment({ existsSyncImpl: () => false, env: {} }), false);
    assert.equal(
      isContainerEnvironment({
        existsSyncImpl: () => false,
        env: { THERMITE_IN_CONTAINER: "1" },
      }),
      true,
    );
    const detContainer = await detectLocalEndpoints("http://127.0.0.1:8800", {
      disableOverlayProbe: true,
      inContainer: true,
      networkInterfacesImpl: fakeIfaces,
      env: {},
    });
    assert.deepEqual(detContainer.lanUrls, []);
    assert.deepEqual(detContainer.containerBridgeUrls, ["http://198.51.100.42:8800"]);
    const detHost = await detectLocalEndpoints("http://127.0.0.1:8800", {
      disableOverlayProbe: true,
      inContainer: false,
      networkInterfacesImpl: fakeIfaces,
      env: {},
    });
    assert.deepEqual(detHost.lanUrls, ["http://198.51.100.42:8800"]);
    assert.equal(detHost.containerBridgeUrls, undefined);

    // A3: parseUdpPortRange single-port mux + range validation + buildRtcConfig + mirrored LAN host candidate
    assert.deepEqual(parseUdpPortRange("49160"), {
      begin: 49160,
      end: 49160,
      normalized: "49160",
      singlePort: true,
    });
    assert.deepEqual(parseUdpPortRange("49160-49160"), {
      begin: 49160,
      end: 49160,
      normalized: "49160",
      singlePort: true,
    });
    assert.deepEqual(parseUdpPortRange("49160-49191"), {
      begin: 49160,
      end: 49191,
      normalized: "49160-49191",
      singlePort: false,
    });
    const muxCfg = buildRtcConfig({ bindAddress: "127.0.0.1", udpPortRange: "49160" });
    assert.equal(muxCfg.portRangeBegin, 49160);
    assert.equal(muxCfg.portRangeEnd, 49160);
    assert.equal(muxCfg.enableIceUdpMux, true);
    const rtcCfg = buildRtcConfig({ bindAddress: "127.0.0.1", udpPortRange: "49160-49191" });
    assert.equal(rtcCfg.portRangeBegin, 49160);
    assert.equal(rtcCfg.portRangeEnd, 49191);
    assert.equal(rtcCfg.enableIceUdpMux, false);
    for (const bad of [
      "80",
      "80-100",
      "50000-49999",
      "49000-49300",
      "65000-70000",
      "abc",
      "49160-",
    ]) {
      assert.throws(() => parseUdpPortRange(bad), /Invalid UDP port range/);
    }
    assert.equal(isRoutableIpv4("203.0.113.10"), true);
    assert.equal(isRoutableIpv4("127.0.0.1"), false);
    assert.equal(isRoutableIpv4(["169", "254", "1", "5"].join(".")), false);
    assert.equal(isRoutableIpv4("not-an-ip"), false);
    assert.equal(
      mirrorContainerHostCandidate(
        "a=candidate:1 1 UDP 2114977791 198.51.100.42 49160 typ host",
        "203.0.113.10",
      ),
      "a=candidate:h1 1 UDP 2114977792 203.0.113.10 49160 typ host",
    );
    assert.equal(
      mirrorContainerHostCandidate(
        "a=candidate:8 1 UDP 1678768383 203.0.113.9 49160 typ srflx raddr 0.0.0.0 rport 0",
        "203.0.113.10",
      ),
      null,
    );
    assert.equal(
      mirrorContainerHostCandidate(
        "a=candidate:1 1 UDP 2114977791 203.0.113.10 49160 typ host",
        "203.0.113.10",
      ),
      null,
    );

    // A3: p2p.configure_network persists & clears udpPortRange and p2p.status exposes inContainer + udpPortRange
    const sql = await createTestPgSql();
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      localUrl: "http://127.0.0.1:8800",
      callAction: async () => ({}) as never,
    });
    const secrets = new Map<string, string>();
    try {
      const pluginSql = await createPluginSql(sql, "p2p-webrtc");
      const plug = createP2pWebrtcPlugin({
        disableOverlayProbe: true,
        connectSignalingOnStart: false,
        inContainer: true,
        udpPortRange: "49160-49191",
      });
      await host.load({
        manifest: plug.manifest,
        setup: plug.setup,
        sql: pluginSql,
        secrets: {
          get: async (k) => secrets.get(k) ?? null,
          set: async (k, v) => {
            if (v === null) secrets.delete(k);
            else secrets.set(k, v);
          },
        },
        settings: {},
      });
      const statusAct = host.actions.get("p2p.status");
      const cfgAct = host.actions.get("p2p.configure_network");
      assert.ok(statusAct && cfgAct);
      const fakeCtx = {
        auth: { principalId: "owner-1", kind: "owner", viaWebPairing: false },
        grant: { capabilities: ["*"] },
      } as never;
      const st1 = (await statusAct.handler({}, fakeCtx)) as {
        inContainer?: boolean;
        udpPortRange?: string;
      };
      assert.equal(st1.inContainer, true);
      assert.equal(st1.udpPortRange, "49160-49191");

      const upd = (await cfgAct.handler({ udpPortRange: "50100-50131" }, fakeCtx)) as {
        udpPortRange?: string;
      };
      assert.equal(upd.udpPortRange, "50100-50131");
      await assert.rejects(
        async () => cfgAct.handler({ udpPortRange: "100-200" }, fakeCtx),
        /Invalid UDP port range/,
      );
      const cleared = (await cfgAct.handler({ udpPortRange: null }, fakeCtx)) as {
        udpPortRange?: string;
      };
      assert.equal(cleared.udpPortRange, undefined);
    } finally {
      if (host.getPlugin("p2p-webrtc")) await host.unload("p2p-webrtc");
      await sql.end();
    }
  });

  test("regression: p2p-webrtc boots cleanly when podman-compose passes literal unexpanded Compose env placeholders", async () => {
    const prevUdp = process.env.THERMITE_P2P_UDP_PORT_RANGE;
    const literalUdp = `${"$"}{THERMITE_P2P_UDP_PORT_RANGE}`;
    const literalPub = `${"$"}{THERMITE_PUBLIC_URL}`;
    process.env.THERMITE_P2P_UDP_PORT_RANGE = literalUdp;
    const sql = await createTestPgSql();
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      localUrl: "http://127.0.0.1:8800",
      callAction: async () => ({}) as never,
    });
    const secrets = new Map<string, string>();
    try {
      const detPlaceholder = await detectLocalEndpoints("http://127.0.0.1:8800", {
        disableOverlayProbe: true,
        inContainer: true,
        networkInterfacesImpl: () => ({}),
        env: { THERMITE_PUBLIC_URL: literalPub },
      });
      assert.equal(detPlaceholder.publicUrl, undefined);

      const pluginSql = await createPluginSql(sql, "p2p-webrtc");
      const plug = createP2pWebrtcPlugin({
        disableOverlayProbe: true,
        connectSignalingOnStart: false,
      });
      await host.load({
        manifest: plug.manifest,
        setup: plug.setup,
        sql: pluginSql,
        secrets: {
          get: async (k) => secrets.get(k) ?? null,
          set: async (k, v) => {
            if (v === null) secrets.delete(k);
            else secrets.set(k, v);
          },
        },
        settings: {},
      });
      assert.ok(host.actions.get("p2p.status"), "p2p.status must register despite unexpanded env");
      const fakeCtx = {
        auth: { principalId: "owner-1", kind: "owner", viaWebPairing: false },
        grant: { capabilities: ["*"] },
      } as never;
      const st = (await host.actions.get("p2p.status")?.handler({}, fakeCtx)) as {
        udpPortRange?: string;
      };
      assert.equal(st.udpPortRange, undefined);
    } finally {
      if (prevUdp === undefined) delete process.env.THERMITE_P2P_UDP_PORT_RANGE;
      else process.env.THERMITE_P2P_UDP_PORT_RANGE = prevUdp;
      if (host.getPlugin("p2p-webrtc")) await host.unload("p2p-webrtc");
      await sql.end();
    }
  });

  test("REQ-193: pairRunner forwards artifactPluginSlugs, noArtifactPlugins, and pluginEnv to joinMachine", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-p2p-art-plugins-"));
    try {
      const ctrl = generateEd25519Identity();
      const token = encodePairToken({
        v: 1,
        controlId: "ctrl_art",
        controlPubKey: ctrl.publicKey,
        directUrls: ["http://203.0.113.20:8800"],
        signalUrl: "wss://signal.usethermite.com",
        enrollToken: "thm_join_art_test",
        expiresAt: Math.floor(Date.now() / 1000) + 900,
      });

      const received: Record<string, unknown>[] = [];
      const env = { THERMITE_PLUGINS_DIR: join(dir, "plugins") };
      const okFetch = (async () =>
        new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch;

      await pairRunner({
        pair: token,
        via: "direct",
        configDir: join(dir, "cfg-1"),
        skipService: true,
        artifactPluginSlugs: ["machinelearning-models", "artifact-s3"],
        ctx: {
          io: {
            env,
            fetch: okFetch,
            joinMachine: async (o) => {
              received.push(o);
              return { machineId: "m_art_1" };
            },
          },
        },
      });
      assert.deepEqual(received[0]?.artifactPluginSlugs, ["machinelearning-models", "artifact-s3"]);
      assert.equal(received[0]?.noArtifactPlugins, undefined);
      assert.equal(received[0]?.pluginEnv, env);

      await pairRunner({
        pair: token,
        via: "direct",
        configDir: join(dir, "cfg-2"),
        skipService: true,
        noArtifactPlugins: true,
        ctx: {
          io: {
            env,
            fetch: okFetch,
            joinMachine: async (o) => {
              received.push(o);
              return { machineId: "m_art_2" };
            },
          },
        },
      });
      assert.equal(received[1]?.artifactPluginSlugs, undefined);
      assert.equal(received[1]?.noArtifactPlugins, true);
      assert.equal(received[1]?.pluginEnv, env);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
