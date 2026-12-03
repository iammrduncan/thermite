// Open-source self-hostable Node 22 standalone WebSocket signal server (handshake only, NOT a data/TURN relay).
// Enforces the exact same wire protocol and privacy limits as worker.ts via protocol.ts.
// Zero disk persistence, zero TURN, zero SDP/ICE/IP/payload logging.

import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import {
  HEALTH_BODY,
  HEALTH_PATH,
  MAX_FRAME_BYTES,
  parseSignalPath,
  type RateLimitConfig,
  type RelayEffect,
  type RelayStats,
  ROOM_TTL_MS,
  SignalRelayEngine,
  type SignalRelayEngineOptions,
  SlidingWindowRateLimiter,
  WS_CLOSE_NORMAL,
  WS_CLOSE_POLICY,
  WS_CLOSE_TOO_BIG,
} from "./protocol.ts";

export type SignalRelayServerOptions = SignalRelayEngineOptions &
  Readonly<{
    host?: string;
    port?: number;
    sweepIntervalMs?: number;
    rateLimit?: Partial<RateLimitConfig>;
    trustProxy?: boolean;
    now?: () => number;
  }>;

export type SignalRelayServer = Readonly<{
  url: string;
  httpUrl: string;
  host: string;
  port: number;
  stats(): RelayStats;
  sweep(now?: number): void;
  close(): Promise<void>;
}>;

type TrackedConn = {
  connId: string;
  ws: WebSocket;
  ip: string;
  openedAt: number;
  boundRoomId?: string;
  cleaned: boolean;
  releaseSlot: (at?: number) => void;
};

function parseReqUrl(raw: string | undefined): URL | null {
  const input = raw ?? "/";
  if (input.startsWith("//")) return null;
  return URL.parse(input, "http://127.0.0.1");
}

function rawToBytes(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  const merged = Buffer.concat(data);
  return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
}

function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers["x-forwarded-for"];
    const first = (Array.isArray(xff) ? xff[0] : xff)?.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? "unknown";
}

function rejectUpgrade(
  socket: Duplex,
  status: number,
  text: string,
  error: string,
  extra = "",
): void {
  const body = JSON.stringify({ error });
  socket.write(
    `HTTP/1.1 ${status} ${text}\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\n${extra}Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
  socket.destroy();
}

const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
};

const safeClose = (ws: WebSocket, code: number, reason: string): void => {
  if (ws.readyState !== WebSocket.CLOSED && ws.readyState !== WebSocket.CLOSING)
    ws.close(code, reason);
};

export async function startSignalRelayServer(
  opts: SignalRelayServerOptions = {},
): Promise<SignalRelayServer> {
  const host = opts.host ?? "127.0.0.1";
  const maxFrameBytes = opts.maxFrameBytes ?? MAX_FRAME_BYTES;
  const roomTtlMs = opts.roomTtlMs ?? ROOM_TTL_MS;
  const trustProxy = opts.trustProxy ?? false;
  const now = opts.now ?? (() => Date.now());

  const engine = new SignalRelayEngine({
    maxFrameBytes,
    roomTtlMs,
    maxMessagesPerSession: opts.maxMessagesPerSession,
  });
  const limiter = new SlidingWindowRateLimiter(opts.rateLimit);
  const conns = new Map<string, TrackedConn>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxFrameBytes });

  const cleanup = (conn: TrackedConn, t: number): void => {
    if (conn.cleaned) return;
    conn.cleaned = true;
    conns.delete(conn.connId);
    conn.releaseSlot(t);
    engine.handleDisconnect(conn.connId);
  };

  const applyEffects = (effects: readonly RelayEffect[], t: number): void => {
    for (const e of effects) {
      const target = conns.get(e.connId);
      if (!target) continue;
      if (e.kind === "send") {
        if (target.ws.readyState === WebSocket.OPEN) target.ws.send(e.payload);
      } else {
        cleanup(target, t);
        safeClose(target.ws, e.code, e.reason);
      }
    }
  };

  const sweep = (t = now()): void => {
    applyEffects(engine.sweepExpired(t), t);
    for (const conn of [...conns.values()]) {
      if (!engine.getSnapshot(conn.connId) && t - conn.openedAt >= roomTtlMs) {
        cleanup(conn, t);
        safeClose(conn.ws, WS_CLOSE_NORMAL, "Registration timeout");
      }
    }
    limiter.prune(t);
  };

  const server = createServer((req, res) => {
    const url = parseReqUrl(req.url);
    if (!url) {
      sendJson(res, 400, { error: "invalid_url" });
      return;
    }
    if (url.pathname === HEALTH_PATH) {
      res.setHeader("access-control-allow-origin", "*");
      res.setHeader("access-control-allow-methods", "GET, OPTIONS");
      if (req.method === "OPTIONS") {
        res.writeHead(204, { "cache-control": "no-store" }).end();
        return;
      }
      if (req.method === "GET") {
        sendJson(res, 200, HEALTH_BODY);
        return;
      }
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    const signalPath = parseSignalPath(url.pathname, url.searchParams);
    if (signalPath.ok) sendJson(res, 426, { error: "upgrade_required" });
    else sendJson(res, signalPath.status, { error: signalPath.error });
  });

  server.on("upgrade", (req, socket, head) => {
    const url = parseReqUrl(req.url);
    if (!url) {
      rejectUpgrade(socket, 400, "Bad Request", "invalid_url");
      return;
    }
    const parsed = parseSignalPath(url.pathname, url.searchParams);
    if (!parsed.ok) {
      rejectUpgrade(
        socket,
        parsed.status,
        parsed.status === 400 ? "Bad Request" : "Not Found",
        parsed.error,
      );
      return;
    }
    if (
      req.method !== "GET" ||
      req.headers.upgrade?.toLowerCase() !== "websocket" ||
      typeof req.headers["sec-websocket-key"] !== "string" ||
      req.headers["sec-websocket-key"].trim().length === 0
    ) {
      rejectUpgrade(socket, 400, "Bad Request", "invalid_websocket_upgrade");
      return;
    }
    const t = now();
    const ip = clientIp(req, trustProxy);
    if (!limiter.tryConnect(ip, t)) {
      engine.noteRateLimited();
      rejectUpgrade(socket, 429, "Too Many Requests", "rate_limited", "Retry-After: 60\r\n");
      return;
    }
    let released = false;
    const releaseSlot = (at = now()): void => {
      if (released) return;
      released = true;
      limiter.releaseConnect(ip, at);
    };
    socket.once("close", () => releaseSlot());
    socket.once("error", () => releaseSlot());
    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        const conn: TrackedConn = {
          connId: randomUUID(),
          ws,
          ip,
          openedAt: t,
          boundRoomId: parsed.roomId,
          cleaned: false,
          releaseSlot,
        };
        conns.set(conn.connId, conn);
        ws.on("message", (data) => {
          const mt = now();
          const bytes = rawToBytes(data);
          if (bytes.byteLength > maxFrameBytes) {
            engine.noteRejectedFrame();
            cleanup(conn, mt);
            safeClose(ws, WS_CLOSE_TOO_BIG, "Message Too Big");
            return;
          }
          if (!limiter.tryMessage(conn.ip, mt)) {
            engine.noteRateLimited();
            if (ws.readyState === WebSocket.OPEN)
              ws.send(JSON.stringify({ type: "error", code: "rate_limited" }));
            cleanup(conn, mt);
            safeClose(ws, WS_CLOSE_POLICY, "Rate limited");
            return;
          }
          applyEffects(engine.handleRawMessage(conn.connId, bytes, mt, conn.boundRoomId), mt);
        });
        ws.on("close", () => cleanup(conn, now()));
        ws.on("error", (err: Error & { code?: string }) => {
          if (err.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") engine.noteRejectedFrame();
          cleanup(conn, now());
        });
      });
    } catch {
      releaseSlot();
      socket.destroy();
    }
  });

  await new Promise<void>((ok, err) => {
    server.once("error", err);
    server.listen(opts.port ?? 0, host, () => {
      server.off("error", err);
      ok();
    });
  });

  const addr = server.address() as AddressInfo;
  const boundHost = addr.address.includes(":") ? `[${addr.address}]` : addr.address;
  const timer = setInterval(
    () => sweep(),
    opts.sweepIntervalMs ?? Math.min(Math.max(1000, Math.floor(roomTtlMs / 2)), 10_000),
  );
  timer.unref();

  return {
    host: addr.address,
    port: addr.port,
    httpUrl: `http://${boundHost}:${addr.port}`,
    url: `ws://${boundHost}:${addr.port}/signal`,
    stats: () => engine.stats(),
    sweep,
    async close() {
      clearInterval(timer);
      const t = now();
      for (const conn of [...conns.values()]) {
        cleanup(conn, t);
        if (conn.ws.readyState === WebSocket.OPEN) conn.ws.close(WS_CLOSE_NORMAL, "Shutdown");
        else conn.ws.terminate();
      }
      await new Promise<void>((done) => wss.close(() => done()));
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

export const startSignalServer = startSignalRelayServer;

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const signal = await startSignalServer({
    host: process.env.HOST || "0.0.0.0",
    port: Number(process.env.PORT || "8787"),
    trustProxy: process.env.TRUST_PROXY === "1",
  });
  process.stdout.write(
    `thermite signal server listening on ${signal.httpUrl} (stateless, maxFrame=${MAX_FRAME_BYTES}B, ttl=${ROOM_TTL_MS}ms, turn=false)\n`,
  );
  const shutdown = () => {
    void signal.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
