import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { type RawData, WebSocket, WebSocketServer } from "ws";

export const MAX_PENDING_FRAMES = 128;
export const MAX_PENDING_BYTES = 2 * 1024 * 1024;
export const UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;

export type NatsWsProxyOptions = Readonly<{
  upstreamUrl: string;
  path?: string;
  upstreamCaPem?: string;
  maxPendingFrames?: number;
  maxPendingBytes?: number;
  connectTimeoutMs?: number;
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
  if (code >= 1000 && code <= 4999 && !RESERVED_CLOSE.has(code)) ws.close(code, reason);
  else ws.close();
}

export function attachNatsWsProxy(server: Server, opts: NatsWsProxyOptions): NatsWsProxy {
  const targetPath = opts.path ?? "/nats";
  const maxPendingFrames = Math.max(1, opts.maxPendingFrames ?? MAX_PENDING_FRAMES);
  const maxPendingBytes = Math.max(1, opts.maxPendingBytes ?? MAX_PENDING_BYTES);
  const connectTimeoutMs = Math.max(50, opts.connectTimeoutMs ?? UPSTREAM_CONNECT_TIMEOUT_MS);
  const wss = new WebSocketServer({ noServer: true });
  const active = new Set<WebSocket>();
  const handled = new WeakSet<IncomingMessage>();

  function bridge(client: WebSocket, req: IncomingMessage): void {
    const protocols = req.headers["sec-websocket-protocol"]
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const up = new WebSocket(
      opts.upstreamUrl,
      protocols,
      opts.upstreamCaPem ? { ca: opts.upstreamCaPem } : undefined,
    );
    active.add(client);
    active.add(up);
    const pending: Array<{ data: RawData; isBinary: boolean }> = [];
    let pendingBytes = 0;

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
    const rejectOverloaded = (reason: string) => {
      clearConnectTimer();
      clearPending();
      active.delete(client);
      active.delete(up);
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

    up.on("open", () => {
      clearConnectTimer();
      for (const f of pending)
        if (up.readyState === WebSocket.OPEN) up.send(f.data, { binary: f.isBinary });
      clearPending();
    });
    client.on("message", (data, isBinary) => {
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
      if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
    });
    client.on("close", (code, reason) => {
      clearConnectTimer();
      clearPending();
      active.delete(client);
      safeClose(up, code, reason);
    });
    up.on("close", (code, reason) => {
      clearConnectTimer();
      clearPending();
      active.delete(up);
      safeClose(client, code, reason);
    });
    client.on("error", () => {
      clearConnectTimer();
      clearPending();
      up.terminate();
    });
    up.on("error", () => {
      clearConnectTimer();
      clearPending();
      if (client.readyState === WebSocket.OPEN) client.close(1011, "Upstream error");
      else client.terminate();
    });
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (new URL(req.url ?? "/", "http://localhost").pathname !== targetPath) return false;
    if (handled.has(req)) return true;
    handled.add(req);
    wss.handleUpgrade(req, socket, head, (client) => bridge(client, req));
    return true;
  }

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    handleUpgrade(req, socket, head);
  };
  server.on("upgrade", onUpgrade);

  return {
    handleUpgrade,
    async close() {
      server.off("upgrade", onUpgrade);
      for (const ws of active) ws.terminate();
      active.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}
