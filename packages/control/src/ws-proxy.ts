import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { type RawData, WebSocket, WebSocketServer } from "ws";

export const MAX_PENDING_FRAMES = 128;
export const MAX_PENDING_BYTES = 2 * 1024 * 1024;
export const UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_WS_PROXY_PING_INTERVAL_MS = 25_000;

export type NatsWsProxyOptions = Readonly<{
  upstreamUrl: string;
  path?: string;
  upstreamCaPem?: string;
  maxPendingFrames?: number;
  maxPendingBytes?: number;
  connectTimeoutMs?: number;
  pingIntervalMs?: number;
}>;
export type NatsWsProxy = {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  close(): Promise<void>;
};

const RESERVED_CLOSE = new Set([1004, 1005, 1006, 1015]);

function rawDataBytes(data: RawData): number {
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (Array.isArray(data)) return data.reduce((sum, b) => sum + b.byteLength, 0);
  return data.byteLength;
}

function safeClose(ws: WebSocket, code: number, reason: Buffer): void {
  if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return;
  if (ws.readyState === WebSocket.CONNECTING) {
    ws.terminate();
    return;
  }
  if (code >= 1000 && code <= 4999 && !RESERVED_CLOSE.has(code)) ws.close(code, reason);
  else ws.close();
}

export function attachNatsWsProxy(server: Server, opts: NatsWsProxyOptions): NatsWsProxy {
  const targetPath = opts.path ?? "/nats";
  const maxPendingFrames = Math.max(1, opts.maxPendingFrames ?? MAX_PENDING_FRAMES);
  const maxPendingBytes = Math.max(1, opts.maxPendingBytes ?? MAX_PENDING_BYTES);
  const connectTimeoutMs = Math.max(50, opts.connectTimeoutMs ?? UPSTREAM_CONNECT_TIMEOUT_MS);
  const pingIntervalMs =
    opts.pingIntervalMs === 0
      ? 0
      : Math.max(25, opts.pingIntervalMs ?? DEFAULT_WS_PROXY_PING_INTERVAL_MS);
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<WebSocket>();
  const upstreams = new Set<WebSocket>();
  const cleanups = new Set<() => void>();
  const handled = new WeakSet<IncomingMessage>();
  let closing = false;
  let closePromise: Promise<void> | null = null;

  function bridge(client: WebSocket, req: IncomingMessage): void {
    if (closing) {
      if (client.readyState === WebSocket.OPEN) client.close(1001, "Proxy shutting down");
      else client.terminate();
      return;
    }
    const protocols = req.headers["sec-websocket-protocol"]
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const up = new WebSocket(
      opts.upstreamUrl,
      protocols,
      opts.upstreamCaPem ? { ca: opts.upstreamCaPem } : undefined,
    );
    clients.add(client);
    upstreams.add(up);
    const pending: Array<{ data: RawData; isBinary: boolean }> = [];
    let pendingBytes = 0;
    let upOpened = false;
    let clientAlive = true;
    let upAlive = true;
    let cleaned = false;

    const clearPending = () => {
      pending.length = 0;
      pendingBytes = 0;
    };
    const clearConnectTimer = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    };
    let keepaliveTimer: NodeJS.Timeout | null = null;
    const clearKeepalive = () => {
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
    };
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearConnectTimer();
      clearKeepalive();
      clearPending();
      clients.delete(client);
      upstreams.delete(up);
      cleanups.delete(cleanup);
    };
    cleanups.add(cleanup);

    const rejectOverloaded = (reason: string) => {
      cleanup();
      if (client.readyState === WebSocket.OPEN) client.close(1013, reason);
      else client.terminate();
      up.terminate();
    };
    let connectTimer: NodeJS.Timeout | null = setTimeout(() => {
      if (up.readyState === WebSocket.CONNECTING) {
        rejectOverloaded("Upstream connect timeout");
      }
    }, connectTimeoutMs);
    connectTimer.unref();

    if (pingIntervalMs > 0) {
      client.on("pong", () => {
        clientAlive = true;
      });
      up.on("pong", () => {
        upAlive = true;
      });
      keepaliveTimer = setInterval(() => {
        if (cleaned || closing) {
          clearKeepalive();
          return;
        }
        if (client.readyState === WebSocket.OPEN) {
          if (!clientAlive) {
            cleanup();
            client.terminate();
            up.terminate();
            return;
          }
          clientAlive = false;
          try {
            client.ping();
          } catch {
            cleanup();
            client.terminate();
            up.terminate();
            return;
          }
        }
        if (up.readyState === WebSocket.OPEN) {
          if (!upAlive) {
            cleanup();
            up.terminate();
            if (client.readyState === WebSocket.OPEN) client.close(1011, "Upstream ping timeout");
            else client.terminate();
            return;
          }
          upAlive = false;
          try {
            up.ping();
          } catch {
            cleanup();
            up.terminate();
            if (client.readyState === WebSocket.OPEN) client.close(1011, "Upstream ping error");
            else client.terminate();
          }
        }
      }, pingIntervalMs);
      keepaliveTimer.unref();
    }

    up.on("open", () => {
      upOpened = true;
      upAlive = true;
      clearConnectTimer();
      if (client.readyState !== WebSocket.OPEN) {
        cleanup();
        up.terminate();
        return;
      }
      for (const f of pending)
        if (up.readyState === WebSocket.OPEN) up.send(f.data, { binary: f.isBinary });
      clearPending();
    });
    client.on("message", (data, isBinary) => {
      clientAlive = true;
      if (up.readyState === WebSocket.OPEN) {
        up.send(data, { binary: isBinary });
      } else if (up.readyState === WebSocket.CONNECTING) {
        const size = rawDataBytes(data);
        if (pending.length >= maxPendingFrames || pendingBytes + size > maxPendingBytes) {
          rejectOverloaded("Upstream pending buffer overflow");
          return;
        }
        pending.push({ data, isBinary });
        pendingBytes += size;
      }
    });
    up.on("message", (data, isBinary) => {
      upAlive = true;
      if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
    });
    client.on("close", (code, reason) => {
      cleanup();
      safeClose(up, code, reason);
    });
    up.on("close", (code, reason) => {
      cleanup();
      if (closing) return;
      safeClose(client, code, reason);
    });
    client.on("error", () => {
      cleanup();
      up.terminate();
    });
    up.on("error", () => {
      cleanup();
      if (closing) return;
      if (client.readyState === WebSocket.OPEN) {
        client.close(upOpened ? 1011 : 1013, upOpened ? "Upstream error" : "Upstream unavailable");
      } else {
        client.terminate();
      }
    });
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (new URL(req.url ?? "/", "http://localhost").pathname !== targetPath) return false;
    if (handled.has(req)) return true;
    handled.add(req);
    if (closing) {
      if (!socket.destroyed) {
        socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      }
      return true;
    }
    wss.handleUpgrade(req, socket, head, (client) => bridge(client, req));
    return true;
  }

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    handleUpgrade(req, socket, head);
  };
  server.on("upgrade", onUpgrade);

  return {
    handleUpgrade,
    close() {
      if (!closePromise) {
        closing = true;
        closePromise = (async () => {
          server.off("upgrade", onUpgrade);
          const openClients = [...clients];
          const openUpstreams = [...upstreams];
          for (const fn of [...cleanups]) fn();
          const closeWaits: Promise<void>[] = [];
          for (const ws of openClients) {
            if (ws.readyState === WebSocket.OPEN) {
              closeWaits.push(
                new Promise<void>((resolve) => {
                  ws.once("close", () => resolve());
                  ws.close(1001, "Proxy shutting down");
                }),
              );
            } else {
              ws.terminate();
            }
          }
          for (const ws of openUpstreams) ws.terminate();
          if (closeWaits.length > 0) {
            let timer: NodeJS.Timeout | undefined;
            await Promise.race([
              Promise.all(closeWaits),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, 150);
                timer.unref?.();
              }),
            ]);
            if (timer) clearTimeout(timer);
            for (const ws of openClients) {
              if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
            }
          }
          await new Promise<void>((resolve) => wss.close(() => resolve()));
        })();
      }
      return closePromise;
    },
  };
}
