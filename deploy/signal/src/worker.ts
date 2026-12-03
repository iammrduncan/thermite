// Cloudflare Worker + Durable Object stateless WebRTC signal server (handshake only, NOT a data/TURN relay).
// WebSocket Hibernation with strictly ephemeral RAM attachments: zero disk, KV, R2, D1,
// or Durable Object storage writes, zero TURN, zero user data, zero payload logging.

import {
  HEALTH_BODY,
  HEALTH_PATH,
  MAX_FRAME_BYTES,
  parseSignalPath,
  type RateLimitConfig,
  type RelayEffect,
  SignalRelayEngine,
  type SignalRelayEngineOptions,
  type SignalRole,
  SlidingWindowRateLimiter,
  utf8ByteLength,
  WS_CLOSE_NORMAL,
  WS_CLOSE_POLICY,
  WS_CLOSE_TOO_BIG,
} from "./protocol.ts";

export interface CfWebSocket {
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}
export interface CfDurableObjectId {
  toString(): string;
}
export interface CfDurableObjectStub {
  fetch(request: Request): Promise<Response>;
}
export interface CfDurableObjectNamespace {
  idFromName(name: string): CfDurableObjectId;
  get(id: CfDurableObjectId): CfDurableObjectStub;
}
// Intentionally omits `storage` so SignalRoomDO is structurally prevented from disk persistence.
export interface CfDurableObjectState {
  acceptWebSocket(ws: CfWebSocket, tags?: readonly string[]): void;
  getWebSockets(tag?: string): readonly CfWebSocket[];
}
export interface CfEnv {
  SIGNAL_ROOMS: CfDurableObjectNamespace;
}
export type CfWebSocketPairFactory = () => readonly [client: CfWebSocket, server: CfWebSocket];
export type CfUpgradeResponseFactory = (client: CfWebSocket) => Response;
export type SignalRoomDOOptions = SignalRelayEngineOptions &
  Readonly<{
    rateLimit?: Partial<RateLimitConfig>;
    now?: () => number;
    createWebSocketPair?: CfWebSocketPairFactory;
    createUpgradeResponse?: CfUpgradeResponseFactory;
  }>;

type SocketAttachment = Readonly<{
  connId: string;
  roomId: string;
  ip: string;
  openedAt: number;
  role?: SignalRole;
  peerId?: string;
  registeredAt?: number;
  lastSeenAt: number;
  messageCount: number;
  controlSecret?: string;
}>;

const HEALTH_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
} as const;

const json = (body: unknown, status = 200, extra?: Readonly<Record<string, string>>): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extra,
    },
  });

const clientIp = (req: Request): string =>
  req.headers.get("cf-connecting-ip")?.trim() ||
  req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
  "unknown";

function defaultPair(): readonly [CfWebSocket, CfWebSocket] {
  const ctor = (globalThis as { WebSocketPair?: new () => { 0: CfWebSocket; 1: CfWebSocket } })
    .WebSocketPair;
  if (!ctor) throw new Error("WebSocketPair unavailable outside Cloudflare Workers runtime");
  const pair = new ctor();
  return [pair[0], pair[1]];
}

const defaultUpgrade: CfUpgradeResponseFactory = (client) =>
  new Response(null, { status: 101, webSocket: client } as ResponseInit);

function isAttachment(v: unknown): v is SocketAttachment {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.connId === "string" &&
    typeof o.roomId === "string" &&
    typeof o.ip === "string" &&
    typeof o.openedAt === "number" &&
    typeof o.lastSeenAt === "number" &&
    typeof o.messageCount === "number"
  );
}

export class SignalRoomDO {
  private readonly ctx: CfDurableObjectState;
  private readonly engine: SignalRelayEngine;
  private readonly limiter: SlidingWindowRateLimiter;
  private readonly now: () => number;
  private readonly createPair: CfWebSocketPairFactory;
  private readonly createUpgrade: CfUpgradeResponseFactory;
  private readonly sockets = new Map<string, CfWebSocket>();
  private hydrated = false;

  constructor(ctx: CfDurableObjectState, _env: CfEnv, opts: SignalRoomDOOptions = {}) {
    this.ctx = ctx;
    this.engine = new SignalRelayEngine(opts);
    this.limiter = new SlidingWindowRateLimiter(opts.rateLimit);
    this.now = opts.now ?? (() => Date.now());
    this.createPair = opts.createWebSocketPair ?? defaultPair;
    this.createUpgrade = opts.createUpgradeResponse ?? defaultUpgrade;
  }

  async fetch(request: Request): Promise<Response> {
    const t = this.now();
    this.sweep(t);
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return json({ error: "upgrade_required" }, 426);
    const url = URL.parse(request.url);
    if (!url) return json({ error: "invalid_url" }, 400);
    const parsed = parseSignalPath(url.pathname, url.searchParams);
    if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
    if (!parsed.roomId) return json({ error: "missing_room_id" }, 400);

    const ip = clientIp(request);
    if (!this.limiter.tryConnect(ip, t)) {
      this.engine.noteRateLimited();
      return json({ error: "rate_limited" }, 429, { "retry-after": "60" });
    }
    const [client, server] = this.createPair();
    const connId = crypto.randomUUID();
    this.ctx.acceptWebSocket(server, [parsed.roomId]);
    server.serializeAttachment({
      connId,
      roomId: parsed.roomId,
      ip,
      openedAt: t,
      lastSeenAt: t,
      messageCount: 0,
    } satisfies SocketAttachment);
    this.sockets.set(connId, server);
    return this.createUpgrade(client);
  }

  webSocketMessage(ws: CfWebSocket, message: string | ArrayBuffer): void {
    const t = this.now();
    this.ensureHydrated(t);
    const att = ws.deserializeAttachment();
    if (!isAttachment(att)) {
      this.safeClose(ws, WS_CLOSE_POLICY, "Missing session metadata");
      return;
    }
    if (utf8ByteLength(message) > this.engine.maxFrameBytes) {
      this.engine.noteRejectedFrame();
      this.detach(att, t);
      this.safeClose(ws, WS_CLOSE_TOO_BIG, "Message Too Big");
      return;
    }
    if (!this.limiter.tryMessage(att.ip, t)) {
      this.engine.noteRateLimited();
      this.safeSend(ws, JSON.stringify({ type: "error", code: "rate_limited" }));
      this.detach(att, t);
      this.safeClose(ws, WS_CLOSE_POLICY, "Rate limited");
      return;
    }
    this.applyEffects(this.engine.handleRawMessage(att.connId, message, t, att.roomId), t);
    this.syncAttachments();
  }

  webSocketClose(ws: CfWebSocket): void {
    const att = ws.deserializeAttachment();
    if (isAttachment(att)) this.detach(att, this.now());
  }

  webSocketError(ws: CfWebSocket): void {
    this.webSocketClose(ws);
  }

  sweep(now = this.now()): void {
    this.ensureHydrated(now);
    this.applyEffects(this.engine.sweepExpired(now), now);
    for (const [, ws] of [...this.sockets]) {
      const att = ws.deserializeAttachment();
      if (isAttachment(att) && !att.role && now - att.openedAt >= this.engine.roomTtlMs) {
        this.detach(att, now);
        this.safeClose(ws, WS_CLOSE_NORMAL, "Registration timeout");
      }
    }
    this.limiter.prune(now);
  }

  stats() {
    return this.engine.stats();
  }

  private ensureHydrated(now: number): void {
    if (this.hydrated) return;
    this.hydrated = true;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (!isAttachment(att)) continue;
      this.sockets.set(att.connId, ws);
      this.limiter.restoreConcurrent(att.ip);
      if (att.role && att.peerId && att.registeredAt !== undefined) {
        this.engine.restoreConnection({
          connId: att.connId,
          roomId: att.roomId,
          role: att.role,
          peerId: att.peerId,
          registeredAt: att.registeredAt,
          lastSeenAt: att.lastSeenAt,
          messageCount: att.messageCount,
          ...(att.controlSecret !== undefined ? { controlSecret: att.controlSecret } : {}),
        });
      }
    }
    this.applyEffects(this.engine.sweepExpired(now), now);
  }

  private applyEffects(effects: readonly RelayEffect[], now: number): void {
    for (const e of effects) {
      const ws = this.sockets.get(e.connId);
      if (!ws) continue;
      if (e.kind === "send") {
        if (!this.safeSend(ws, e.payload)) {
          const att = ws.deserializeAttachment();
          if (isAttachment(att)) this.detach(att, now);
          else this.sockets.delete(e.connId);
          this.safeClose(ws, WS_CLOSE_NORMAL, "Socket send failed");
        }
      } else {
        const att = ws.deserializeAttachment();
        if (isAttachment(att)) this.detach(att, now);
        else this.sockets.delete(e.connId);
        this.safeClose(ws, e.code, e.reason);
      }
    }
  }

  private syncAttachments(): void {
    for (const [connId, ws] of this.sockets) {
      const att = ws.deserializeAttachment();
      const snap = this.engine.getSnapshot(connId);
      if (!isAttachment(att) || !snap) continue;
      ws.serializeAttachment({
        ...att,
        role: snap.role,
        peerId: snap.peerId,
        registeredAt: snap.registeredAt,
        lastSeenAt: snap.lastSeenAt,
        messageCount: snap.messageCount,
        ...(snap.controlSecret !== undefined ? { controlSecret: snap.controlSecret } : {}),
      } satisfies SocketAttachment);
    }
  }

  private detach(att: SocketAttachment, now: number): void {
    if (!this.sockets.delete(att.connId)) return;
    this.limiter.releaseConnect(att.ip, now);
    this.engine.handleDisconnect(att.connId);
  }

  private safeSend(ws: CfWebSocket, payload: string): boolean {
    try {
      ws.send(payload);
      return true;
    } catch {
      return false;
    }
  }
  private safeClose(ws: CfWebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      /* closed */
    }
  }
}

export type WorkerHandlerOptions = Readonly<{
  rateLimit?: Partial<RateLimitConfig>;
  now?: () => number;
}>;

export function createWorkerHandler(opts: WorkerHandlerOptions = {}) {
  const edgeLimiter = new SlidingWindowRateLimiter(opts.rateLimit);
  const now = opts.now ?? (() => Date.now());
  return {
    async fetch(request: Request, env: CfEnv): Promise<Response> {
      const url = URL.parse(request.url);
      if (!url) return json({ error: "invalid_url" }, 400);
      if (url.pathname === HEALTH_PATH) {
        if (request.method === "OPTIONS")
          return new Response(null, { status: 204, headers: HEALTH_HEADERS });
        if (request.method === "GET")
          return new Response(JSON.stringify(HEALTH_BODY), {
            status: 200,
            headers: HEALTH_HEADERS,
          });
        return json({ error: "method_not_allowed" }, 405);
      }
      const parsed = parseSignalPath(url.pathname, url.searchParams);
      if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
        return json({ error: "upgrade_required" }, 426);
      if (!parsed.roomId) return json({ error: "missing_room_id" }, 400);
      const t = now();
      const ip = clientIp(request);
      if (!edgeLimiter.tryConnect(ip, t))
        return json({ error: "rate_limited" }, 429, { "retry-after": "60" });
      edgeLimiter.releaseConnect(ip, t);
      return env.SIGNAL_ROOMS.get(env.SIGNAL_ROOMS.idFromName(parsed.roomId)).fetch(request);
    },
  };
}

export { MAX_FRAME_BYTES };
export default createWorkerHandler();
