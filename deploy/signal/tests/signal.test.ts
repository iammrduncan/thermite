import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import { describe, it } from "node:test";
import { WebSocket } from "ws";
import { startSignalRelayServer } from "../src/node-server.ts";
import {
  HEALTH_BODY,
  isValidPeerId,
  isValidRoomId,
  MAX_FRAME_BYTES,
  MAX_MESSAGES_PER_SESSION,
  parseSignalFrame,
  parseSignalPath,
  ROOM_TTL_MS,
  SignalRelayEngine,
  SlidingWindowRateLimiter,
  WS_CLOSE_NORMAL,
  WS_CLOSE_POLICY,
  WS_CLOSE_TOO_BIG,
} from "../src/protocol.ts";
import {
  type CfDurableObjectState,
  type CfEnv,
  type CfWebSocket,
  createWorkerHandler,
  SignalRoomDO,
  type SignalRoomDOOptions,
} from "../src/worker.ts";

const ROOM_HEX = createHash("sha256").update("thermite-test-control-key-1").digest("hex");
const ROOM_B64 = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_ab123";

type WsClient = Readonly<{
  ws: WebSocket;
  nextJson(timeoutMs?: number): Promise<Record<string, unknown>>;
  waitClose(timeoutMs?: number): Promise<{ code: number; reason: string }>;
  sendJson(obj: unknown): void;
  close(): void;
}>;

async function connectWs(url: string, headers?: Record<string, string>): Promise<WsClient> {
  const ws = new WebSocket(url, { headers });
  const queue: string[] = [];
  const waiters: Array<(msg: string) => void> = [];
  let closed: { code: number; reason: string } | undefined;
  const closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

  ws.on("message", (data) => {
    const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
    const waiter = waiters.shift();
    if (waiter) waiter(text);
    else queue.push(text);
  });

  ws.on("close", (code, reasonBuf) => {
    closed = { code, reason: reasonBuf.toString("utf8") };
    while (closeWaiters.length > 0) closeWaiters.shift()?.(closed);
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  return {
    ws,
    sendJson(obj: unknown) {
      ws.send(JSON.stringify(obj));
    },
    nextJson(timeoutMs = 2000) {
      const queued = queue.shift();
      if (queued !== undefined)
        return Promise.resolve(JSON.parse(queued) as Record<string, unknown>);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for WS message")),
          timeoutMs,
        );
        waiters.push((msg) => {
          clearTimeout(timer);
          resolve(JSON.parse(msg) as Record<string, unknown>);
        });
      });
    },
    waitClose(timeoutMs = 2000) {
      if (closed) return Promise.resolve(closed);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for WS close")),
          timeoutMs,
        );
        closeWaiters.push((info) => {
          clearTimeout(timer);
          resolve(info);
        });
      });
    },
    close() {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    },
  };
}

function sendRawTcp(host: string, port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host, port }, () => {
      sock.write(payload);
    });
    let out = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("Timed out waiting for raw TCP response"));
    }, 2000);
    sock.on("data", (chunk) => {
      out += chunk.toString("utf8");
    });
    sock.once("close", () => {
      clearTimeout(timer);
      resolve(out);
    });
    sock.once("error", (err) => {
      clearTimeout(timer);
      if (out.length > 0) resolve(out);
      else reject(err);
    });
  });
}

function makeExactFrame(targetBytes: number): string {
  const base = {
    type: "offer",
    roomId: ROOM_HEX,
    from: "peer-1",
    to: "control",
    payload: "",
  };
  const overhead = Buffer.byteLength(JSON.stringify(base), "utf8");
  const padLen = targetBytes - overhead;
  assert.ok(padLen > 0, "targetBytes must exceed envelope overhead");
  const frame = JSON.stringify({ ...base, payload: "x".repeat(padLen) });
  assert.equal(Buffer.byteLength(frame, "utf8"), targetBytes);
  return frame;
}

describe("protocol (pure Sans-I/O)", () => {
  it("validates roomId (hex64 and base64url) and peerId formats", () => {
    assert.equal(isValidRoomId(ROOM_HEX), true);
    assert.equal(isValidRoomId(ROOM_B64), true);
    assert.equal(isValidRoomId("a".repeat(22)), true);
    assert.equal(isValidRoomId("a".repeat(21)), false);
    assert.equal(isValidRoomId("a".repeat(65)), false);
    assert.equal(isValidRoomId("../etc/passwd01234567890"), false);
    assert.equal(isValidRoomId("has+slash/and=equals0000"), false);
    assert.equal(isValidRoomId(""), false);
    assert.equal(isValidRoomId(123), false);

    assert.equal(isValidPeerId("control"), true);
    assert.equal(isValidPeerId("runner_gpu-01.a"), true);
    assert.equal(isValidPeerId(""), false);
    assert.equal(isValidPeerId("bad peer"), false);
    assert.equal(isValidPeerId("a".repeat(65)), false);
  });

  it("parses /signal and /v1/signal paths with optional roomId", () => {
    assert.deepEqual(parseSignalPath("/signal", new URLSearchParams()), { ok: true });
    assert.deepEqual(parseSignalPath("/v1/signal", new URLSearchParams(`roomId=${ROOM_HEX}`)), {
      ok: true,
      roomId: ROOM_HEX,
    });
    assert.deepEqual(parseSignalPath(`/signal/${ROOM_B64}`, new URLSearchParams()), {
      ok: true,
      roomId: ROOM_B64,
    });
    assert.deepEqual(parseSignalPath("/signal", new URLSearchParams("roomId=short")), {
      ok: false,
      status: 400,
      error: "invalid_room_id",
    });
    assert.deepEqual(
      parseSignalPath(`/signal/${ROOM_HEX}`, new URLSearchParams(`roomId=${ROOM_B64}`)),
      { ok: false, status: 400, error: "room_id_mismatch" },
    );
    assert.deepEqual(parseSignalPath("/other", new URLSearchParams()), {
      ok: false,
      status: 404,
      error: "not_found",
    });
  });

  it("enforces exact 4096-byte UTF-8 frame cap and validates all 5 message types", () => {
    const exactOk = parseSignalFrame(makeExactFrame(MAX_FRAME_BYTES));
    assert.equal(exactOk.ok, true);
    if (exactOk.ok) assert.equal(exactOk.bytes, MAX_FRAME_BYTES);

    const tooBig = parseSignalFrame(makeExactFrame(MAX_FRAME_BYTES + 1));
    assert.equal(tooBig.ok, false);
    if (!tooBig.ok) {
      assert.equal(tooBig.closeCode, WS_CLOSE_TOO_BIG);
      assert.equal(tooBig.code, "frame_too_large");
    }

    // Multi-byte UTF-8: JS string length < 4096, but UTF-8 byte length > 4096.
    const multiByte = JSON.stringify({
      type: "offer",
      roomId: ROOM_HEX,
      from: "peer-1",
      to: "control",
      payload: "\u2603".repeat(1400), // 1400 chars = 4200 UTF-8 bytes
    });
    assert.ok(multiByte.length < MAX_FRAME_BYTES);
    const multiRes = parseSignalFrame(multiByte);
    assert.equal(multiRes.ok, false);
    if (!multiRes.ok) assert.equal(multiRes.closeCode, WS_CLOSE_TOO_BIG);

    // Register, offer (sdp & payload), answer, ice (string & object), close, and unknown field stripping.
    const reg = parseSignalFrame(
      JSON.stringify({
        type: "register",
        roomId: ROOM_HEX,
        role: "control",
        peerId: "control",
        authNonce: "nonce-1",
        extraField: "ignored",
      }),
    );
    assert.equal(reg.ok, true);
    if (reg.ok) {
      assert.equal("extraField" in reg.message, false);
      assert.equal(reg.message.type, "register");
    }

    const iceObj = parseSignalFrame(
      JSON.stringify({
        type: "ice",
        roomId: ROOM_HEX,
        from: "peer-1",
        to: "control",
        candidate: {
          candidate: "candidate:1 1 UDP 2122260223 203.0.113.10 54400 typ host",
          sdpMid: "0",
        },
      }),
    );
    assert.equal(iceObj.ok, true);

    const badJson = parseSignalFrame("{not-json");
    assert.equal(badJson.ok, false);
    if (!badJson.ok) assert.equal(badJson.closeCode, WS_CLOSE_POLICY);

    const badUtf8 = parseSignalFrame(new Uint8Array([0xff, 0xfe, 0xfd]));
    assert.equal(badUtf8.ok, false);
    if (!badUtf8.ok) assert.equal(badUtf8.closeCode, WS_CLOSE_POLICY);

    const missingSdp = parseSignalFrame(
      JSON.stringify({ type: "offer", roomId: ROOM_HEX, from: "peer-1", to: "control" }),
    );
    assert.equal(missingSdp.ok, false);
  });

  it("enforces control exclusivity, star routing, 32-msg budget, and 60s RAM TTL", () => {
    const engine = new SignalRelayEngine();
    const t0 = 1_700_000_000_000;

    // Register control #1 with ephemeral controlSecret; unauthenticated/wrong-secret takeover refused.
    engine.handleRawMessage(
      "c1",
      JSON.stringify({
        type: "register",
        roomId: ROOM_HEX,
        role: "control",
        peerId: "control",
        controlSecret: "ephemeral-secret-1",
      }),
      t0,
    );
    const noSecTakeover = engine.handleRawMessage(
      "c-attacker-1",
      JSON.stringify({ type: "register", roomId: ROOM_HEX, role: "control", peerId: "control" }),
      t0 + 5,
    );
    assert.ok(
      noSecTakeover.some(
        (e) =>
          e.kind === "send" &&
          e.connId === "c-attacker-1" &&
          e.payload.includes("control_occupied"),
      ),
    );
    assert.ok(
      noSecTakeover.some(
        (e) => e.kind === "close" && e.connId === "c-attacker-1" && e.code === WS_CLOSE_POLICY,
      ),
    );
    assert.equal(
      noSecTakeover.some((e) => e.connId === "c1"),
      false,
    );

    const wrongSecTakeover = engine.handleRawMessage(
      "c-attacker-2",
      JSON.stringify({
        type: "register",
        roomId: ROOM_HEX,
        role: "control",
        peerId: "control",
        controlSecret: "wrong-secret",
      }),
      t0 + 6,
    );
    assert.ok(
      wrongSecTakeover.some(
        (e) => e.kind === "close" && e.connId === "c-attacker-2" && e.code === WS_CLOSE_POLICY,
      ),
    );

    // Matching controlSecret cleanly replaces stale control #1 with control #2.
    const repFx = engine.handleRawMessage(
      "c2",
      JSON.stringify({
        type: "register",
        roomId: ROOM_HEX,
        role: "control",
        peerId: "control",
        controlSecret: "ephemeral-secret-1",
      }),
      t0 + 10,
    );
    assert.ok(
      repFx.some((e) => e.kind === "close" && e.connId === "c1" && e.code === WS_CLOSE_NORMAL),
    );

    // Without controlSecret, live control cannot be hijacked until disconnect/expiry.
    engine.handleRawMessage(
      "plain-c1",
      JSON.stringify({ type: "register", roomId: ROOM_B64, role: "control", peerId: "control" }),
      t0 + 11,
    );
    const plainHijack = engine.handleRawMessage(
      "plain-attacker",
      JSON.stringify({ type: "register", roomId: ROOM_B64, role: "control", peerId: "control" }),
      t0 + 12,
    );
    assert.ok(
      plainHijack.some(
        (e) => e.kind === "close" && e.connId === "plain-attacker" && e.code === WS_CLOSE_POLICY,
      ),
    );
    engine.handleDisconnect("plain-c1");
    const plainReconnect = engine.handleRawMessage(
      "plain-c2",
      JSON.stringify({ type: "register", roomId: ROOM_B64, role: "control", peerId: "control" }),
      t0 + 13,
    );
    assert.ok(
      plainReconnect.some(
        (e) => e.kind === "send" && e.connId === "plain-c2" && e.payload.includes("registered"),
      ),
    );
    engine.handleDisconnect("plain-c2");

    // Register two peers simultaneously.
    engine.handleRawMessage(
      "p1",
      JSON.stringify({ type: "register", roomId: ROOM_HEX, role: "peer", peerId: "peer-1" }),
      t0 + 20,
    );
    engine.handleRawMessage(
      "p2",
      JSON.stringify({ type: "register", roomId: ROOM_HEX, role: "peer", peerId: "peer-2" }),
      t0 + 20,
    );

    // Peer-to-peer routing is rejected (star topology).
    const p2pFx = engine.handleRawMessage(
      "p1",
      JSON.stringify({
        type: "offer",
        roomId: ROOM_HEX,
        from: "peer-1",
        to: "peer-2",
        payload: "enc",
      }),
      t0 + 30,
    );
    assert.equal(
      p2pFx.some((e) => e.connId === "p2"),
      false,
    );
    assert.ok(
      p2pFx.some(
        (e) => e.kind === "send" && e.connId === "p1" && e.payload.includes("invalid_target"),
      ),
    );

    // Unregistered socket, cross-room boundRoomId mismatch, and sender spoofing all close with 1008.
    const unregFx = engine.handleRawMessage(
      "unreg",
      JSON.stringify({
        type: "offer",
        roomId: ROOM_HEX,
        from: "peer-x",
        to: "control",
        payload: "x",
      }),
      t0 + 30,
    );
    assert.ok(
      unregFx.some((e) => e.kind === "close" && e.connId === "unreg" && e.code === WS_CLOSE_POLICY),
    );

    const mismatchFx = engine.handleRawMessage(
      "xroom",
      JSON.stringify({ type: "register", roomId: ROOM_B64, role: "peer", peerId: "peer-x" }),
      t0 + 30,
      ROOM_HEX,
    );
    assert.ok(
      mismatchFx.some(
        (e) => e.kind === "close" && e.connId === "xroom" && e.code === WS_CLOSE_POLICY,
      ),
    );

    engine.handleRawMessage(
      "spoof",
      JSON.stringify({ type: "register", roomId: ROOM_HEX, role: "peer", peerId: "peer-spoof" }),
      t0 + 30,
    );
    const spoofFx = engine.handleRawMessage(
      "spoof",
      JSON.stringify({
        type: "offer",
        roomId: ROOM_HEX,
        from: "peer-1",
        to: "control",
        payload: "spoof",
      }),
      t0 + 30,
    );
    assert.ok(
      spoofFx.some((e) => e.kind === "close" && e.connId === "spoof" && e.code === WS_CLOSE_POLICY),
    );

    // Consume remaining 31 messages for peer-1 (total 32 including rejected attempt above).
    for (let i = 1; i < MAX_MESSAGES_PER_SESSION; i += 1) {
      const fx = engine.handleRawMessage(
        "p1",
        JSON.stringify({
          type: "ice",
          roomId: ROOM_HEX,
          from: "peer-1",
          to: "control",
          candidate: `c-${i}`,
        }),
        t0 + 30 + i,
      );
      assert.ok(fx.some((e) => e.kind === "send" && e.connId === "c2"));
    }

    // 33rd message exceeds budget and closes peer-1 with 1008.
    const overFx = engine.handleRawMessage(
      "p1",
      JSON.stringify({
        type: "ice",
        roomId: ROOM_HEX,
        from: "peer-1",
        to: "control",
        candidate: "overflow",
      }),
      t0 + 100,
    );
    assert.ok(
      overFx.some((e) => e.kind === "close" && e.connId === "p1" && e.code === WS_CLOSE_POLICY),
    );
    assert.equal(
      overFx.some((e) => e.connId === "c2"),
      false,
    );

    // Re-registering same peerId within TTL preserves exhausted budget.
    engine.handleRawMessage(
      "p1-new",
      JSON.stringify({ type: "register", roomId: ROOM_HEX, role: "peer", peerId: "peer-1" }),
      t0 + 200,
    );
    const reOver = engine.handleRawMessage(
      "p1-new",
      JSON.stringify({
        type: "offer",
        roomId: ROOM_HEX,
        from: "peer-1",
        to: "control",
        payload: "bypass",
      }),
      t0 + 210,
    );
    assert.ok(
      reOver.some((e) => e.kind === "close" && e.connId === "p1-new" && e.code === WS_CLOSE_POLICY),
    );

    // Peer-2 still has its own independent 32-message budget.
    const p2Ok = engine.handleRawMessage(
      "p2",
      JSON.stringify({
        type: "offer",
        roomId: ROOM_HEX,
        from: "peer-2",
        to: "control",
        sdp: "v=0...",
      }),
      t0 + 220,
    );
    assert.ok(p2Ok.some((e) => e.kind === "send" && e.connId === "c2"));

    // After 60_000 ms of inactivity, peer-2 and idle control room expire completely.
    const sweepFx = engine.sweepExpired(t0 + 220 + ROOM_TTL_MS);
    assert.ok(
      sweepFx.some((e) => e.kind === "close" && e.connId === "p2" && e.code === WS_CLOSE_NORMAL),
    );
    assert.ok(
      sweepFx.some((e) => e.kind === "close" && e.connId === "c2" && e.code === WS_CLOSE_NORMAL),
    );
    assert.equal(engine.stats().activeRooms, 0);
    assert.equal(engine.stats().activeConnections, 0);
  });

  it("refreshes control room TTL on control ping->pong and rejects peer pings", () => {
    const engine = new SignalRelayEngine();
    const t0 = 2_000_000;
    engine.handleRawMessage(
      "ctrl-1",
      JSON.stringify({
        type: "register",
        roomId: ROOM_HEX,
        role: "control",
        peerId: "control-main",
      }),
      t0,
    );
    const pongFx = engine.handleRawMessage(
      "ctrl-1",
      JSON.stringify({ type: "ping", roomId: ROOM_HEX }),
      t0 + 45_000,
    );
    assert.equal(pongFx.length, 1);
    assert.equal(pongFx[0]?.kind, "send");
    assert.deepEqual(JSON.parse((pongFx[0] as { payload: string }).payload), {
      type: "pong",
      roomId: ROOM_HEX,
    });
    // Still alive at t0 + 90_000 (45s after ping, past original 60s register time).
    assert.equal(engine.sweepExpired(t0 + 90_000).length, 0);
    assert.equal(engine.stats().activeConnections, 1);

    // Peer ping is rejected with ping_control_only.
    engine.handleRawMessage(
      "peer-1",
      JSON.stringify({ type: "register", roomId: ROOM_HEX, role: "peer", peerId: "peer-1" }),
      t0 + 91_000,
    );
    const peerPingFx = engine.handleRawMessage(
      "peer-1",
      JSON.stringify({ type: "ping", roomId: ROOM_HEX }),
      t0 + 91_500,
    );
    assert.ok(
      peerPingFx.some(
        (e) => e.kind === "send" && JSON.parse(e.payload).code === "ping_control_only",
      ),
    );
    // Once control stops pinging for 60s, it still sweeps out of RAM.
    const swept = engine.sweepExpired(t0 + 91_500 + ROOM_TTL_MS);
    assert.ok(swept.some((e) => e.kind === "close" && e.connId === "ctrl-1"));
    assert.equal(engine.stats().activeRooms, 0);
  });

  it("does not extend a stale control TTL when control_occupied reconnects are rejected", () => {
    const engine = new SignalRelayEngine();
    const t0 = 3_000_000;
    engine.handleRawMessage(
      "ctrl-old",
      JSON.stringify({
        type: "register",
        roomId: ROOM_HEX,
        role: "control",
        peerId: "control-main",
        controlSecret: "old-secret",
      }),
      t0,
    );
    // Repeated rejected attempts every 20s must NOT keep ctrl-old alive past t0 + ROOM_TTL_MS.
    const rej1 = engine.handleRawMessage(
      "ctrl-new-1",
      JSON.stringify({
        type: "register",
        roomId: ROOM_HEX,
        role: "control",
        peerId: "control-main",
        controlSecret: "new-secret",
      }),
      t0 + 20_000,
    );
    assert.ok(
      rej1.some((e) => e.kind === "send" && JSON.parse(e.payload).code === "control_occupied"),
    );
    const rej2 = engine.handleRawMessage(
      "ctrl-new-2",
      JSON.stringify({
        type: "register",
        roomId: ROOM_HEX,
        role: "control",
        peerId: "control-main",
        controlSecret: "new-secret",
      }),
      t0 + 45_000,
    );
    assert.ok(
      rej2.some((e) => e.kind === "send" && JSON.parse(e.payload).code === "control_occupied"),
    );

    // At t0 + ROOM_TTL_MS + 1, ctrl-old expires and ctrl-new-3 registers cleanly!
    const okFx = engine.handleRawMessage(
      "ctrl-new-3",
      JSON.stringify({
        type: "register",
        roomId: ROOM_HEX,
        role: "control",
        peerId: "control-main",
        controlSecret: "new-secret",
      }),
      t0 + ROOM_TTL_MS + 1,
    );
    assert.ok(okFx.some((e) => e.kind === "close" && e.connId === "ctrl-old"));
    assert.ok(
      okFx.some(
        (e) =>
          e.kind === "send" &&
          e.connId === "ctrl-new-3" &&
          JSON.parse(e.payload).type === "registered",
      ),
    );
  });

  it("enforces sliding-window per-IP rate limits and prunes stale buckets", () => {
    const lim = new SlidingWindowRateLimiter({
      windowMs: 60_000,
      maxConnections: 2,
      maxMessages: 2,
      maxConcurrent: 1,
    });
    const t0 = 10_000;
    assert.equal(lim.tryConnect("203.0.113.10", t0), true);
    // Max concurrent = 1
    assert.equal(lim.tryConnect("203.0.113.10", t0 + 1), false);
    lim.releaseConnect("203.0.113.10", t0 + 2);
    // 2nd connection in window allowed
    assert.equal(lim.tryConnect("203.0.113.10", t0 + 3), true);
    lim.releaseConnect("203.0.113.10", t0 + 4);
    // 3rd connection in same window rejected
    assert.equal(lim.tryConnect("203.0.113.10", t0 + 5), false);
    // After window elapses, allowed again
    assert.equal(lim.tryConnect("203.0.113.10", t0 + 60_005), true);

    assert.equal(lim.tryMessage("203.0.113.10", t0 + 60_010), true);
    assert.equal(lim.tryMessage("203.0.113.10", t0 + 60_011), true);
    assert.equal(lim.tryMessage("203.0.113.10", t0 + 60_012), false);
    lim.releaseConnect("203.0.113.10", t0 + 130_000);
    lim.prune(t0 + 130_000);
    assert.equal(lim.tryMessage("203.0.113.10", t0 + 130_001), true);
  });
});

describe("node-server (live WebSocket signal server)", () => {
  it("serves GET /health, handles /signal and /v1/signal handshakes, and logs zero payloads", async () => {
    let nowMs = 2_000_000_000_000;
    const relay = await startSignalRelayServer({ host: "127.0.0.1", port: 0, now: () => nowMs });
    const origLog = console.log;
    const origInfo = console.info;
    const origWarn = console.warn;
    const origError = console.error;
    let consoleCalls = 0;
    const countCall = () => {
      consoleCalls += 1;
    };
    console.log = countCall;
    console.info = countCall;
    console.warn = countCall;
    console.error = countCall;

    try {
      const healthRes = await fetch(`${relay.httpUrl}/health`);
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), HEALTH_BODY);

      const nonUpgrade = await fetch(`${relay.httpUrl}/signal`);
      assert.equal(nonUpgrade.status, 426);

      const missingRes = await fetch(`${relay.httpUrl}/not-found`);
      assert.equal(missingRes.status, 404);

      const ctrl = await connectWs(
        `${relay.httpUrl.replace("http", "ws")}/v1/signal?roomId=${ROOM_HEX}`,
      );
      const p1 = await connectWs(`${relay.url}?roomId=${ROOM_HEX}`);
      const p2 = await connectWs(relay.url);

      ctrl.sendJson({
        type: "register",
        roomId: ROOM_HEX,
        role: "control",
        peerId: "control",
        authNonce: "n1",
      });
      assert.equal((await ctrl.nextJson()).type, "registered");

      p1.sendJson({ type: "register", roomId: ROOM_HEX, role: "peer", peerId: "peer-1" });
      const p1Reg = await p1.nextJson();
      assert.equal(p1Reg.type, "registered");
      assert.equal(p1Reg.controlOnline, true);

      p2.sendJson({ type: "register", roomId: ROOM_HEX, role: "peer", peerId: "peer-2" });
      assert.equal((await p2.nextJson()).type, "registered");

      // Peer 1 -> Control offer (encrypted envelope), Control -> Peer 1 answer.
      p1.sendJson({
        type: "offer",
        roomId: ROOM_HEX,
        from: "peer-1",
        to: "control",
        payload: "sealed-offer-1",
      });
      const gotOffer = await ctrl.nextJson();
      assert.equal(gotOffer.type, "offer");
      assert.equal(gotOffer.from, "peer-1");
      assert.equal(gotOffer.payload, "sealed-offer-1");

      ctrl.sendJson({
        type: "answer",
        roomId: ROOM_HEX,
        from: "control",
        to: "peer-1",
        payload: "sealed-answer-1",
      });
      const gotAnswer = await p1.nextJson();
      assert.equal(gotAnswer.type, "answer");
      assert.equal(gotAnswer.payload, "sealed-answer-1");

      // Peer 2 -> Control SDP offer + ICE.
      p2.sendJson({
        type: "offer",
        roomId: ROOM_HEX,
        from: "peer-2",
        to: "control",
        sdp: "v=0\r\no=- 1 2 IN IP4 203.0.113.10\r\n",
      });
      assert.equal((await ctrl.nextJson()).from, "peer-2");
      p2.sendJson({
        type: "ice",
        roomId: ROOM_HEX,
        from: "peer-2",
        to: "control",
        candidate: "candidate:1 1 udp 1 203.0.113.10 9 typ host",
      });
      assert.equal((await ctrl.nextJson()).type, "ice");

      // Peer 1 closes handshake; Control receives close and peer-1 socket closes cleanly.
      p1.sendJson({
        type: "close",
        roomId: ROOM_HEX,
        from: "peer-1",
        to: "control",
        reason: "ice_connected",
      });
      assert.equal((await ctrl.nextJson()).type, "close");
      assert.equal((await p1.waitClose()).code, WS_CLOSE_NORMAL);

      // Advance clock past 60s TTL; idle peer-2 and control are swept out of RAM.
      nowMs += ROOM_TTL_MS + 1;
      relay.sweep(nowMs);
      assert.equal((await p2.waitClose()).code, WS_CLOSE_NORMAL);
      assert.equal((await ctrl.waitClose()).code, WS_CLOSE_NORMAL);
      assert.equal(relay.stats().activeRooms, 0);
      assert.equal(consoleCalls, 0);
    } finally {
      console.log = origLog;
      console.info = origInfo;
      console.warn = origWarn;
      console.error = origError;
      await relay.close();
    }
  });

  it("rejects > 4096 byte frames with 1009, enforces 32-msg budget, control replacement, and per-IP rate limits", async () => {
    const nowMs = 3_000_000_000_000;
    const relay = await startSignalRelayServer({
      host: "127.0.0.1",
      port: 0,
      now: () => nowMs,
      trustProxy: true,
      rateLimit: { windowMs: 60_000, maxConnections: 10, maxMessages: 40, maxConcurrent: 8 },
    });

    try {
      const c1 = await connectWs(relay.url, { "x-forwarded-for": "198.51.100.1" });
      c1.sendJson({
        type: "register",
        roomId: ROOM_HEX,
        role: "control",
        peerId: "control",
        controlSecret: "live-ctrl-secret",
      });
      await c1.nextJson();

      // Unauthenticated takeover attempt while control is live is rejected with control_occupied + 1008.
      const hijack = await connectWs(relay.url, { "x-forwarded-for": "198.51.100.9" });
      hijack.sendJson({ type: "register", roomId: ROOM_HEX, role: "control", peerId: "control" });
      assert.equal((await hijack.nextJson()).code, "control_occupied");
      assert.equal((await hijack.waitClose()).code, WS_CLOSE_POLICY);

      // Matching controlSecret cleanly replaces stale socket.
      const c2 = await connectWs(relay.url, { "x-forwarded-for": "198.51.100.2" });
      c2.sendJson({
        type: "register",
        roomId: ROOM_HEX,
        role: "control",
        peerId: "control",
        controlSecret: "live-ctrl-secret",
      });
      await c2.nextJson();
      const staleClose = await c1.waitClose();
      assert.equal(staleClose.code, WS_CLOSE_NORMAL);

      // Exact 4096-byte frame succeeds; 4097-byte frame closes with 1009.
      const pSize = await connectWs(relay.url, { "x-forwarded-for": "198.51.100.3" });
      pSize.sendJson({ type: "register", roomId: ROOM_HEX, role: "peer", peerId: "peer-1" });
      await pSize.nextJson();
      pSize.ws.send(makeExactFrame(MAX_FRAME_BYTES));
      const deliveredMax = await c2.nextJson();
      assert.equal(deliveredMax.type, "offer");

      pSize.ws.send(makeExactFrame(MAX_FRAME_BYTES + 1));
      const tooBigClose = await pSize.waitClose();
      assert.equal(tooBigClose.code, WS_CLOSE_TOO_BIG);

      // 32-message cap on a fresh peer session.
      const pCap = await connectWs(relay.url, { "x-forwarded-for": "198.51.100.4" });
      pCap.sendJson({ type: "register", roomId: ROOM_HEX, role: "peer", peerId: "peer-cap" });
      await pCap.nextJson();
      for (let i = 0; i < MAX_MESSAGES_PER_SESSION; i += 1) {
        pCap.sendJson({
          type: "ice",
          roomId: ROOM_HEX,
          from: "peer-cap",
          to: "control",
          candidate: `cand-${i}`,
        });
        await c2.nextJson();
      }
      pCap.sendJson({
        type: "ice",
        roomId: ROOM_HEX,
        from: "peer-cap",
        to: "control",
        candidate: "cand-over",
      });
      const errMsg = await pCap.nextJson();
      assert.equal(errMsg.code, "budget_exceeded");
      assert.equal((await pCap.waitClose()).code, WS_CLOSE_POLICY);

      // Per-IP connection rate limit returns HTTP 429 on upgrade.
      const rlRelay = await startSignalRelayServer({
        host: "127.0.0.1",
        port: 0,
        now: () => nowMs,
        trustProxy: true,
        rateLimit: { windowMs: 60_000, maxConnections: 1, maxMessages: 2, maxConcurrent: 1 },
      });
      try {
        const first = await connectWs(rlRelay.url, { "x-forwarded-for": "203.0.113.55" });
        await assert.rejects(
          () => connectWs(rlRelay.url, { "x-forwarded-for": "203.0.113.55" }),
          /429/,
        );

        // Per-IP message rate limit closes with 1008.
        first.sendJson({ type: "register", roomId: ROOM_HEX, role: "control", peerId: "control" });
        await first.nextJson();
        first.sendJson({
          type: "ice",
          roomId: ROOM_HEX,
          from: "control",
          to: "nobody",
          candidate: "a",
        });
        await first.nextJson();
        first.sendJson({
          type: "ice",
          roomId: ROOM_HEX,
          from: "control",
          to: "nobody",
          candidate: "b",
        });
        assert.equal((await first.nextJson()).code, "rate_limited");
        assert.equal((await first.waitClose()).code, WS_CLOSE_POLICY);
      } finally {
        await rlRelay.close();
      }

      c2.close();
    } finally {
      await relay.close();
    }
  });

  it("releases per-IP concurrent slots on malformed WebSocket upgrades (H8) and rejects malformed req.url cleanly (M3)", async () => {
    const maxConcurrent = 2;
    const relay = await startSignalRelayServer({
      host: "127.0.0.1",
      port: 0,
      trustProxy: true,
      rateLimit: { windowMs: 60_000, maxConnections: 30, maxMessages: 60, maxConcurrent },
    });

    try {
      // M3: malformed req.url on both plain HTTP and upgrade must return 400 without crashing.
      const badHttp = await sendRawTcp(
        relay.host,
        relay.port,
        "GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
      );
      assert.match(badHttp, /^HTTP\/1\.1 400 /);
      assert.ok(badHttp.includes("invalid_url"));

      const badUpgradeUrl = await sendRawTcp(
        relay.host,
        relay.port,
        "GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      );
      assert.match(badUpgradeUrl, /^HTTP\/1\.1 400 /);
      assert.ok(badUpgradeUrl.includes("invalid_url"));

      const protoRelUpgrade = await sendRawTcp(
        relay.host,
        relay.port,
        "GET //evil.example/signal HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      );
      assert.match(protoRelUpgrade, /^HTTP\/1\.1 400 /);

      // H8: send maxConcurrent + 5 malformed upgrades missing Sec-WebSocket-Key AND
      // maxConcurrent + 5 upgrades that pass header checks and get rejected inside ws.handleUpgrade.
      for (let i = 0; i < maxConcurrent + 5; i += 1) {
        const missingKey = await sendRawTcp(
          relay.host,
          relay.port,
          "GET /signal HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Forwarded-For: 203.0.113.77\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n\r\n",
        );
        assert.match(missingKey, /^HTTP\/1\.1 400 /);

        const badWsVersion = await sendRawTcp(
          relay.host,
          relay.port,
          "GET /signal HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Forwarded-For: 203.0.113.77\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: not-a-valid-16b-key\r\nSec-WebSocket-Version: 99\r\n\r\n",
        );
        assert.match(badWsVersion, /^HTTP\/1\.1 (400|426) /);
      }

      // Subsequent valid upgrade from the exact same IP must succeed with activeConnections === 1.
      const valid = await connectWs(relay.url, { "x-forwarded-for": "203.0.113.77" });
      valid.sendJson({ type: "register", roomId: ROOM_HEX, role: "control", peerId: "control" });
      assert.equal((await valid.nextJson()).type, "registered");
      assert.equal(relay.stats().activeConnections, 1);

      const healthRes = await fetch(`${relay.httpUrl}/health`);
      assert.equal(healthRes.status, 200);
      valid.close();
    } finally {
      await relay.close();
    }
  });
});

class MockCfSocket implements CfWebSocket {
  attachment: unknown;
  sent: string[] = [];
  closed?: { code?: number; reason?: string };

  send(data: string | ArrayBuffer): void {
    this.sent.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }
  closeCode(): number | undefined {
    return this.closed?.code;
  }
  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }
  deserializeAttachment(): unknown {
    return this.attachment;
  }
}

function createMockDoHarness(opts: SignalRoomDOOptions = {}) {
  const accepted: MockCfSocket[] = [];
  const state: CfDurableObjectState = {
    acceptWebSocket(ws) {
      accepted.push(ws as MockCfSocket);
    },
    getWebSockets() {
      return accepted.filter((s) => s.closed === undefined);
    },
  };
  const pairs: Array<{ client: MockCfSocket; server: MockCfSocket }> = [];
  const createRoom = (overrideOpts: SignalRoomDOOptions = {}) =>
    new SignalRoomDO(state, {} as CfEnv, {
      ...opts,
      ...overrideOpts,
      createWebSocketPair: () => {
        const client = new MockCfSocket();
        const server = new MockCfSocket();
        pairs.push({ client, server });
        return [client, server];
      },
      createUpgradeResponse: () =>
        new Response(null, { status: 200, headers: { "x-test-upgraded": "1" } }),
    });
  return { state, accepted, pairs, createRoom };
}

describe("worker (Cloudflare Worker + Durable Object Hibernation harness)", () => {
  it("routes /health, rejects bad requests, enforces edge rate limits, and keys DOs by roomId", async () => {
    const nowMs = 4_000_000_000_000;
    const routedIds: string[] = [];
    const env: CfEnv = {
      SIGNAL_ROOMS: {
        idFromName(name) {
          routedIds.push(name);
          return { toString: () => `do:${name}` };
        },
        get() {
          return {
            async fetch() {
              return new Response(JSON.stringify({ upgraded: true }), { status: 200 });
            },
          };
        },
      },
    };
    const worker = createWorkerHandler({
      now: () => nowMs,
      rateLimit: { windowMs: 60_000, maxConnections: 2, maxMessages: 20, maxConcurrent: 4 },
    });

    const health = await worker.fetch(new Request("https://signal.example/health"), env);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), HEALTH_BODY);

    const opt = await worker.fetch(
      new Request("https://signal.example/health", { method: "OPTIONS" }),
      env,
    );
    assert.equal(opt.status, 204);

    const notFound = await worker.fetch(new Request("https://signal.example/other"), env);
    assert.equal(notFound.status, 404);

    const noUpgrade = await worker.fetch(
      new Request(`https://signal.example/signal?roomId=${ROOM_HEX}`),
      env,
    );
    assert.equal(noUpgrade.status, 426);

    const missingRoom = await worker.fetch(
      new Request("https://signal.example/signal", { headers: { upgrade: "websocket" } }),
      env,
    );
    assert.equal(missingRoom.status, 400);

    const badRoom = await worker.fetch(
      new Request("https://signal.example/v1/signal?roomId=bad", {
        headers: { upgrade: "websocket" },
      }),
      env,
    );
    assert.equal(badRoom.status, 400);

    const wsReq = () =>
      new Request(`https://signal.example/v1/signal?roomId=${ROOM_HEX}`, {
        headers: { upgrade: "websocket", "cf-connecting-ip": "203.0.113.20" },
      });

    assert.equal((await worker.fetch(wsReq(), env)).status, 200);
    assert.equal((await worker.fetch(wsReq(), env)).status, 200);
    assert.deepEqual(routedIds, [ROOM_HEX, ROOM_HEX]);

    // 3rd request from same IP within window returns 429.
    const limited = await worker.fetch(wsReq(), env);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
  });

  it("relays in SignalRoomDO, survives WebSocket Hibernation with zero storage, and enforces all caps", async () => {
    let nowMs = 5_000_000_000_000;
    const h = createMockDoHarness({
      now: () => nowMs,
      rateLimit: { windowMs: 60_000, maxConnections: 10, maxMessages: 50, maxConcurrent: 8 },
    });
    const do1 = h.createRoom();

    const upgradeReq = (ip: string) =>
      new Request(`https://signal.example/signal?roomId=${ROOM_HEX}`, {
        headers: { upgrade: "websocket", "cf-connecting-ip": ip },
      });

    assert.equal((await do1.fetch(upgradeReq("203.0.113.1"))).headers.get("x-test-upgraded"), "1");
    assert.equal((await do1.fetch(upgradeReq("203.0.113.2"))).headers.get("x-test-upgraded"), "1");
    assert.equal((await do1.fetch(upgradeReq("203.0.113.3"))).headers.get("x-test-upgraded"), "1");

    const ctrlPair = h.pairs[0];
    const peer1Pair = h.pairs[1];
    const peer2Pair = h.pairs[2];
    assert.ok(ctrlPair && peer1Pair && peer2Pair);
    const ctrlWs = ctrlPair.server;
    const peer1Ws = peer1Pair.server;
    const peer2Ws = peer2Pair.server;

    do1.webSocketMessage(
      ctrlWs,
      JSON.stringify({
        type: "register",
        roomId: ROOM_HEX,
        role: "control",
        peerId: "control",
        controlSecret: "do-ctrl-secret",
      }),
    );
    do1.webSocketMessage(
      peer1Ws,
      JSON.stringify({ type: "register", roomId: ROOM_HEX, role: "peer", peerId: "peer-1" }),
    );
    do1.webSocketMessage(
      peer2Ws,
      JSON.stringify({ type: "register", roomId: ROOM_HEX, role: "peer", peerId: "peer-2" }),
    );

    // Exchange 5 signaling messages on peer-1 before hibernation.
    for (let i = 0; i < 5; i += 1) {
      do1.webSocketMessage(
        peer1Ws,
        JSON.stringify({
          type: "ice",
          roomId: ROOM_HEX,
          from: "peer-1",
          to: "control",
          candidate: `pre-${i}`,
        }),
      );
    }
    assert.equal(ctrlWs.sent.filter((m) => m.includes("pre-")).length, 5);

    // Simulate Cloudflare DO hibernation: fresh SignalRoomDO instance with empty memory,
    // recovering strictly from ctx.getWebSockets() + ws.deserializeAttachment() (zero storage!).
    const do2 = h.createRoom();
    assert.equal("storage" in h.state, false);

    // Unauthenticated control takeover after hibernation is still refused (L3 persisted in attachment).
    assert.equal((await do2.fetch(upgradeReq("203.0.113.4"))).headers.get("x-test-upgraded"), "1");
    const hijackPair = h.pairs[3];
    assert.ok(hijackPair);
    do2.webSocketMessage(
      hijackPair.server,
      JSON.stringify({ type: "register", roomId: ROOM_HEX, role: "control", peerId: "control" }),
    );
    assert.equal(hijackPair.server.closeCode(), WS_CLOSE_POLICY);
    assert.ok(hijackPair.server.sent.some((m) => m.includes("control_occupied")));
    assert.equal(ctrlWs.closeCode(), undefined);

    // Control sends answer to peer-1 after waking from hibernation.
    do2.webSocketMessage(
      ctrlWs,
      JSON.stringify({
        type: "answer",
        roomId: ROOM_HEX,
        from: "control",
        to: "peer-1",
        payload: "post-hibernation",
      }),
    );
    assert.ok(peer1Ws.sent.some((m) => m.includes("post-hibernation")));

    // Oversized > 4096 byte frame on peer-2 closes immediately with 1009.
    do2.webSocketMessage(peer2Ws, makeExactFrame(MAX_FRAME_BYTES + 1));
    assert.equal(peer2Ws.closeCode(), WS_CLOSE_TOO_BIG);

    // Peer-1 has used 6 of 32 messages across hibernation; next 26 succeed, 27th closes with 1008.
    for (let i = 6; i < MAX_MESSAGES_PER_SESSION; i += 1) {
      do2.webSocketMessage(
        peer1Ws,
        JSON.stringify({
          type: "ice",
          roomId: ROOM_HEX,
          from: "peer-1",
          to: "control",
          candidate: `post-${i}`,
        }),
      );
    }
    assert.equal(peer1Ws.closeCode(), undefined);

    do2.webSocketMessage(
      peer1Ws,
      JSON.stringify({
        type: "ice",
        roomId: ROOM_HEX,
        from: "peer-1",
        to: "control",
        candidate: "overflow",
      }),
    );
    assert.equal(peer1Ws.closeCode(), WS_CLOSE_POLICY);

    // Advance clock 60s and sweep -> idle Control expires cleanly.
    nowMs += ROOM_TTL_MS + 1;
    do2.sweep(nowMs);
    assert.equal(ctrlWs.closeCode(), WS_CLOSE_NORMAL);
    assert.equal(do2.stats().activeRooms, 0);
  });

  it("enforces per-IP connection and message rate limits inside SignalRoomDO with zero logging", async () => {
    const nowMs = 6_000_000_000_000;
    const h = createMockDoHarness({
      now: () => nowMs,
      rateLimit: { windowMs: 60_000, maxConnections: 1, maxMessages: 2, maxConcurrent: 1 },
    });
    const room = h.createRoom();
    const origLog = console.log;
    let logged = 0;
    console.log = () => {
      logged += 1;
    };
    try {
      const req = () =>
        new Request(`https://signal.example/signal?roomId=${ROOM_HEX}`, {
          headers: { upgrade: "websocket", "cf-connecting-ip": "198.51.100.99" },
        });
      assert.equal((await room.fetch(req())).headers.get("x-test-upgraded"), "1");
      assert.equal((await room.fetch(req())).status, 429);

      const pair = h.pairs[0];
      assert.ok(pair);
      room.webSocketMessage(
        pair.server,
        JSON.stringify({ type: "register", roomId: ROOM_HEX, role: "control", peerId: "control" }),
      );
      room.webSocketMessage(
        pair.server,
        JSON.stringify({
          type: "ice",
          roomId: ROOM_HEX,
          from: "control",
          to: "p1",
          candidate: "c1",
        }),
      );
      room.webSocketMessage(
        pair.server,
        JSON.stringify({
          type: "ice",
          roomId: ROOM_HEX,
          from: "control",
          to: "p1",
          candidate: "c2",
        }),
      );
      assert.equal(pair.server.closeCode(), WS_CLOSE_POLICY);
      assert.ok(pair.server.sent.some((m) => m.includes("rate_limited")));
      assert.equal(logged, 0);
    } finally {
      console.log = origLog;
    }
  });
});
