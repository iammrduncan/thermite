// Pure Sans-I/O wire validation, stateless WebRTC handshake signal-room rules, and sliding-window rate limiting.
// Zero I/O, zero disk persistence, zero payload logging. Shared by Worker and Node signal servers (NOT a data/TURN relay).

export const MAX_FRAME_BYTES = 4096;
export const ROOM_TTL_MS = 60_000;
export const MAX_MESSAGES_PER_SESSION = 32;
export const SIGNAL_PATHS = ["/signal", "/v1/signal"] as const;
export const HEALTH_PATH = "/health";

export const WS_CLOSE_NORMAL = 1000;
export const WS_CLOSE_POLICY = 1008;
export const WS_CLOSE_TOO_BIG = 1009;

export const HEALTH_BODY = {
  ok: true,
  mode: "stateless-signal-only",
  maxFrameBytes: MAX_FRAME_BYTES,
  roomTtlMs: ROOM_TTL_MS,
  turnHosted: false,
} as const;

export type RateLimitConfig = Readonly<{
  windowMs: number;
  maxConnections: number;
  maxMessages: number;
  maxConcurrent: number;
}>;

export const DEFAULT_RATE_LIMIT: RateLimitConfig = {
  windowMs: 60_000,
  maxConnections: 30,
  maxMessages: 120,
  maxConcurrent: 16,
};

export type SignalRole = "control" | "peer";
export type IceCandidateValue = string | Readonly<Record<string, unknown>>;

type PeerMeta = Readonly<{ roomId: string; from: string; to: string }>;
type SdpFields = PeerMeta &
  Readonly<{ sdp?: string; payload?: string; pubKey?: string; sig?: string }>;

export type RegisterMessage = Readonly<{
  type: "register";
  roomId: string;
  role: SignalRole;
  peerId: string;
  controlSecret?: string;
  authNonce?: string;
  pubKey?: string;
  sig?: string;
}>;
export type OfferMessage = Readonly<{ type: "offer" } & SdpFields>;
export type AnswerMessage = Readonly<{ type: "answer" } & SdpFields>;
export type IceMessage = Readonly<
  PeerMeta & { type: "ice"; candidate?: IceCandidateValue; payload?: string }
>;
export type PingMessage = Readonly<{ type: "ping"; roomId: string }>;
export type CloseMessage = Readonly<{
  type: "close";
  roomId: string;
  from: string;
  to?: string;
  reason?: string;
}>;
export type SignalMessage =
  | RegisterMessage
  | PingMessage
  | OfferMessage
  | AnswerMessage
  | IceMessage
  | CloseMessage;

export type ParseFrameResult =
  | Readonly<{ ok: true; message: SignalMessage; bytes: number }>
  | Readonly<{ ok: false; closeCode: number; code: string; reason: string }>;

export type RelayEffect =
  | Readonly<{ kind: "send"; connId: string; payload: string }>
  | Readonly<{ kind: "close"; connId: string; code: number; reason: string }>;

export type RelayStats = Readonly<{
  activeRooms: number;
  activeConnections: number;
  relayedMessages: number;
  relayedBytes: number;
  rejectedFrames: number;
  rateLimited: number;
}>;

export type ConnectionSnapshot = Readonly<{
  connId: string;
  roomId: string;
  role: SignalRole;
  peerId: string;
  registeredAt: number;
  lastSeenAt: number;
  messageCount: number;
  controlSecret?: string;
}>;

export type SignalRelayEngineOptions = Readonly<{
  maxFrameBytes?: number;
  roomTtlMs?: number;
  maxMessagesPerSession?: number;
}>;

export type SignalPathResult =
  | Readonly<{ ok: true; roomId?: string }>
  | Readonly<{ ok: false; status: 400 | 404; error: string }>;

export const ROOM_ID_HEX_RE = /^[0-9a-f]{64}$/;
export const ROOM_ID_B64URL_RE = /^[A-Za-z0-9_-]{22,64}$/;
export const PEER_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function isValidRoomId(value: unknown): value is string {
  return typeof value === "string" && (ROOM_ID_HEX_RE.test(value) || ROOM_ID_B64URL_RE.test(value));
}

export function isValidPeerId(value: unknown): value is string {
  return typeof value === "string" && PEER_ID_RE.test(value);
}

export function utf8ByteLength(raw: string | Uint8Array | ArrayBuffer): number {
  return typeof raw === "string" ? encoder.encode(raw).byteLength : raw.byteLength;
}

export function parseSignalPath(pathname: string, params: URLSearchParams): SignalPathResult {
  let pathRoom: string | undefined;
  let matched = false;
  for (const base of SIGNAL_PATHS) {
    if (pathname === base) {
      matched = true;
      break;
    }
    if (pathname.startsWith(`${base}/`)) {
      matched = true;
      pathRoom = pathname.slice(base.length + 1);
      break;
    }
  }
  if (!matched) return { ok: false, status: 404, error: "not_found" };
  const queryRoom = params.get("roomId") ?? params.get("room") ?? undefined;
  if (pathRoom !== undefined && queryRoom !== undefined && pathRoom !== queryRoom) {
    return { ok: false, status: 400, error: "room_id_mismatch" };
  }
  const roomId = pathRoom ?? queryRoom;
  if (roomId !== undefined && !isValidRoomId(roomId)) {
    return { ok: false, status: 400, error: "invalid_room_id" };
  }
  return roomId !== undefined ? { ok: true, roomId } : { ok: true };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function optStr(obj: Record<string, unknown>, key: string, max: number): string | undefined | null {
  const v = obj[key];
  if (v === undefined) return undefined;
  return typeof v === "string" && v.length > 0 && v.length <= max ? v : null;
}

function bad(code: string, reason: string, closeCode = WS_CLOSE_POLICY): ParseFrameResult {
  return { ok: false, closeCode, code, reason };
}

export function parseSignalFrame(
  raw: string | Uint8Array | ArrayBuffer,
  maxFrameBytes = MAX_FRAME_BYTES,
): ParseFrameResult {
  const bytes = utf8ByteLength(raw);
  if (bytes > maxFrameBytes) return bad("frame_too_large", "Message Too Big", WS_CLOSE_TOO_BIG);
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof raw === "string" ? raw : decoder.decode(raw));
  } catch {
    return bad("invalid_json", "Invalid JSON");
  }
  if (!isRecord(parsed)) return bad("invalid_frame", "Expected JSON object");
  const { type, roomId } = parsed;
  if (!isValidRoomId(roomId)) return bad("invalid_room_id", "Invalid roomId");

  if (type === "register") {
    if (parsed.role !== "control" && parsed.role !== "peer")
      return bad("invalid_role", "Invalid role");
    if (!isValidPeerId(parsed.peerId)) return bad("invalid_peer_id", "Invalid peerId");
    const controlSecret = optStr(parsed, "controlSecret", 256);
    const authNonce = optStr(parsed, "authNonce", 256);
    const pubKey = optStr(parsed, "pubKey", 256);
    const sig = optStr(parsed, "sig", 256);
    if (controlSecret === null || authNonce === null || pubKey === null || sig === null) {
      return bad("invalid_field", "Invalid register metadata");
    }
    return {
      ok: true,
      bytes,
      message: {
        type: "register",
        roomId,
        role: parsed.role,
        peerId: parsed.peerId,
        ...(controlSecret ? { controlSecret } : {}),
        ...(authNonce ? { authNonce } : {}),
        ...(pubKey ? { pubKey } : {}),
        ...(sig ? { sig } : {}),
      },
    };
  }

  if (type === "ping") {
    return { ok: true, bytes, message: { type: "ping", roomId } };
  }

  if (!isValidPeerId(parsed.from)) return bad("invalid_from", "Invalid from");

  if (type === "offer" || type === "answer") {
    if (!isValidPeerId(parsed.to)) return bad("invalid_to", "Invalid to");
    const sdp = optStr(parsed, "sdp", maxFrameBytes);
    const payload = optStr(parsed, "payload", maxFrameBytes);
    const pubKey = optStr(parsed, "pubKey", 256);
    const sig = optStr(parsed, "sig", 256);
    if (sdp === null || payload === null || pubKey === null || sig === null) {
      return bad("invalid_field", "Invalid offer/answer field");
    }
    if (!sdp && !payload) return bad("missing_payload", "Expected sdp or payload");
    return {
      ok: true,
      bytes,
      message: {
        type,
        roomId,
        from: parsed.from,
        to: parsed.to,
        ...(sdp ? { sdp } : {}),
        ...(payload ? { payload } : {}),
        ...(pubKey ? { pubKey } : {}),
        ...(sig ? { sig } : {}),
      },
    };
  }

  if (type === "ice") {
    if (!isValidPeerId(parsed.to)) return bad("invalid_to", "Invalid to");
    const payload = optStr(parsed, "payload", maxFrameBytes);
    if (payload === null) return bad("invalid_field", "Invalid ice payload");
    let candidate: IceCandidateValue | undefined;
    if (parsed.candidate !== undefined) {
      if (
        (typeof parsed.candidate === "string" && parsed.candidate.length > 0) ||
        (isRecord(parsed.candidate) && typeof parsed.candidate.candidate === "string")
      ) {
        candidate = parsed.candidate;
      } else {
        return bad("invalid_candidate", "Invalid ice candidate");
      }
    }
    if (candidate === undefined && !payload) {
      return bad("missing_candidate", "Expected candidate or payload");
    }
    return {
      ok: true,
      bytes,
      message: {
        type: "ice",
        roomId,
        from: parsed.from,
        to: parsed.to,
        ...(candidate !== undefined ? { candidate } : {}),
        ...(payload ? { payload } : {}),
      },
    };
  }

  if (type === "close") {
    if (parsed.to !== undefined && !isValidPeerId(parsed.to)) {
      return bad("invalid_to", "Invalid to");
    }
    const reason = optStr(parsed, "reason", 128);
    if (reason === null) return bad("invalid_field", "Invalid close reason");
    return {
      ok: true,
      bytes,
      message: {
        type: "close",
        roomId,
        from: parsed.from,
        ...(parsed.to !== undefined ? { to: parsed.to } : {}),
        ...(reason ? { reason } : {}),
      },
    };
  }

  return bad("unknown_type", "Unsupported message type");
}

const errJson = (code: string, extra?: Readonly<Record<string, string>>): string =>
  JSON.stringify({ type: "error", code, ...extra });
const sendFx = (connId: string, payload: string): RelayEffect => ({
  kind: "send",
  connId,
  payload,
});
const closeFx = (connId: string, code: number, reason: string): RelayEffect => ({
  kind: "close",
  connId,
  code,
  reason,
});

function secretEquals(a: string, b: string): boolean {
  const ba = encoder.encode(a);
  const bb = encoder.encode(b);
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i += 1) diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

type Slot = {
  connId: string;
  peerId: string;
  registeredAt: number;
  lastSeenAt: number;
  messageCount: number;
  controlSecret?: string;
};
type RoomState = {
  roomId: string;
  lastActivityAt: number;
  control?: Slot;
  peers: Map<string, Slot>;
  budgets: Map<string, { count: number; expiresAt: number }>;
};

// Core stateless room relay engine: room TTL, 32-msg budget, control slot exclusivity.
export class SignalRelayEngine {
  readonly maxFrameBytes: number;
  readonly roomTtlMs: number;
  readonly maxMessagesPerSession: number;
  private readonly rooms = new Map<string, RoomState>();
  private readonly conns = new Map<string, { roomId: string; role: SignalRole; peerId: string }>();
  private relayedMessages = 0;
  private relayedBytes = 0;
  private rejectedFrames = 0;
  private rateLimitedCount = 0;

  constructor(opts: SignalRelayEngineOptions = {}) {
    this.maxFrameBytes = opts.maxFrameBytes ?? MAX_FRAME_BYTES;
    this.roomTtlMs = opts.roomTtlMs ?? ROOM_TTL_MS;
    this.maxMessagesPerSession = opts.maxMessagesPerSession ?? MAX_MESSAGES_PER_SESSION;
  }

  noteRateLimited(): void {
    this.rateLimitedCount += 1;
  }
  noteRejectedFrame(): void {
    this.rejectedFrames += 1;
  }

  stats(): RelayStats {
    return {
      activeRooms: this.rooms.size,
      activeConnections: this.conns.size,
      relayedMessages: this.relayedMessages,
      relayedBytes: this.relayedBytes,
      rejectedFrames: this.rejectedFrames,
      rateLimited: this.rateLimitedCount,
    };
  }

  getSnapshot(connId: string): ConnectionSnapshot | undefined {
    const ref = this.conns.get(connId);
    const room = ref ? this.rooms.get(ref.roomId) : undefined;
    const slot =
      ref && room
        ? ref.role === "control"
          ? room.control
          : room.peers.get(ref.peerId)
        : undefined;
    if (!ref || !slot || slot.connId !== connId) return undefined;
    return {
      connId,
      ...ref,
      registeredAt: slot.registeredAt,
      lastSeenAt: slot.lastSeenAt,
      messageCount: slot.messageCount,
      ...(slot.controlSecret !== undefined ? { controlSecret: slot.controlSecret } : {}),
    };
  }

  restoreConnection(s: ConnectionSnapshot): void {
    const room = this.room(s.roomId, s.lastSeenAt);
    room.lastActivityAt = Math.max(room.lastActivityAt, s.lastSeenAt);
    const slot: Slot = {
      connId: s.connId,
      peerId: s.peerId,
      registeredAt: s.registeredAt,
      lastSeenAt: s.lastSeenAt,
      messageCount: s.messageCount,
      ...(s.controlSecret !== undefined ? { controlSecret: s.controlSecret } : {}),
    };
    if (s.role === "control") room.control = slot;
    else {
      room.peers.set(s.peerId, slot);
      room.budgets.set(s.peerId, {
        count: s.messageCount,
        expiresAt: s.lastSeenAt + this.roomTtlMs,
      });
    }
    this.conns.set(s.connId, { roomId: s.roomId, role: s.role, peerId: s.peerId });
  }

  handleRawMessage(
    connId: string,
    raw: string | Uint8Array | ArrayBuffer,
    now: number,
    boundRoomId?: string,
  ): RelayEffect[] {
    const fx = this.sweepExpired(now);
    const parsed = parseSignalFrame(raw, this.maxFrameBytes);
    if (!parsed.ok) {
      return this.fail(
        fx,
        connId,
        parsed.code,
        parsed.reason,
        parsed.closeCode,
        parsed.closeCode !== WS_CLOSE_TOO_BIG,
      );
    }
    if (boundRoomId !== undefined && parsed.message.roomId !== boundRoomId) {
      return this.fail(fx, connId, "room_mismatch", "Room mismatch");
    }
    if (parsed.message.type === "register")
      return this.onRegister(connId, parsed.message, now, fx);
    if (parsed.message.type === "ping") return this.onPing(connId, parsed.message, now, fx);
    return this.onSignal(connId, parsed.message, parsed.bytes, now, fx);
  }

  handleDisconnect(connId: string): void {
    const ref = this.conns.get(connId);
    if (!ref) return;
    this.conns.delete(connId);
    const room = this.rooms.get(ref.roomId);
    if (!room) return;
    if (ref.role === "control" && room.control?.connId === connId) room.control = undefined;
    else if (ref.role === "peer" && room.peers.get(ref.peerId)?.connId === connId) {
      room.peers.delete(ref.peerId);
    }
    if (!room.control && room.peers.size === 0) this.rooms.delete(ref.roomId);
  }

  sweepExpired(now: number): RelayEffect[] {
    const fx: RelayEffect[] = [];
    for (const [roomId, room] of this.rooms) {
      for (const peer of [...room.peers.values()]) {
        if (now - peer.lastSeenAt >= this.roomTtlMs) {
          this.evictPeer(room, peer, fx, WS_CLOSE_NORMAL, "Session TTL expired");
        }
      }
      for (const [peerId, b] of room.budgets) {
        if (now >= b.expiresAt && !room.peers.has(peerId)) room.budgets.delete(peerId);
      }
      if (
        room.control &&
        (now - room.control.lastSeenAt >= this.roomTtlMs ||
          (room.peers.size === 0 && now - room.lastActivityAt >= this.roomTtlMs))
      ) {
        this.conns.delete(room.control.connId);
        fx.push(closeFx(room.control.connId, WS_CLOSE_NORMAL, "Room TTL expired"));
        room.control = undefined;
      }
      if (!room.control && room.peers.size === 0) this.rooms.delete(roomId);
    }
    return fx;
  }

  private room(roomId: string, now: number): RoomState {
    let r = this.rooms.get(roomId);
    if (!r) {
      r = { roomId, lastActivityAt: now, peers: new Map(), budgets: new Map() };
      this.rooms.set(roomId, r);
    }
    return r;
  }

  private fail(
    fx: RelayEffect[],
    connId: string,
    code: string,
    reason: string,
    closeCode = WS_CLOSE_POLICY,
    sendErr = true,
  ): RelayEffect[] {
    this.rejectedFrames += 1;
    if (sendErr) fx.push(sendFx(connId, errJson(code)));
    fx.push(closeFx(connId, closeCode, reason));
    this.handleDisconnect(connId);
    return fx;
  }

  private consumeBudget(
    room: RoomState,
    peer: Slot,
    now: number,
    fx: RelayEffect[],
    notifyConnId: string,
    errExtra: Readonly<Record<string, string>>,
  ): boolean {
    if (peer.messageCount >= this.maxMessagesPerSession) {
      this.rejectedFrames += 1;
      fx.push(sendFx(notifyConnId, errJson("budget_exceeded", errExtra)));
      this.evictPeer(room, peer, fx, WS_CLOSE_POLICY, "Message budget exceeded");
      return false;
    }
    peer.messageCount += 1;
    peer.lastSeenAt = now;
    room.budgets.set(peer.peerId, { count: peer.messageCount, expiresAt: now + this.roomTtlMs });
    return true;
  }

  private onRegister(
    connId: string,
    msg: RegisterMessage,
    now: number,
    fx: RelayEffect[],
  ): RelayEffect[] {
    if (this.conns.has(connId))
      return this.fail(fx, connId, "already_registered", "Already registered");
    const existingRoom = this.rooms.get(msg.roomId);
    if (msg.role === "control" && existingRoom?.control && existingRoom.control.connId !== connId) {
      const existingSecret = existingRoom.control.controlSecret;
      const authorized =
        existingSecret !== undefined &&
        msg.controlSecret !== undefined &&
        secretEquals(existingSecret, msg.controlSecret);
      if (!authorized) {
        return this.fail(
          fx,
          connId,
          "control_occupied",
          "Control slot already occupied",
          WS_CLOSE_POLICY,
        );
      }
      this.conns.delete(existingRoom.control.connId);
      fx.push(closeFx(existingRoom.control.connId, WS_CLOSE_NORMAL, "Replaced by new control"));
    }

    const room = this.room(msg.roomId, now);
    room.lastActivityAt = now;

    if (msg.role === "control") {
      room.control = {
        connId,
        peerId: msg.peerId,
        registeredAt: now,
        lastSeenAt: now,
        messageCount: 0,
        ...(msg.controlSecret !== undefined ? { controlSecret: msg.controlSecret } : {}),
      };
    } else {
      const prior = room.peers.get(msg.peerId);
      if (prior && prior.connId !== connId) {
        this.conns.delete(prior.connId);
        fx.push(closeFx(prior.connId, WS_CLOSE_NORMAL, "Replaced by new peer"));
      }
      const saved = room.budgets.get(msg.peerId);
      const count = Math.max(
        prior?.messageCount ?? 0,
        saved && now < saved.expiresAt ? saved.count : 0,
      );
      room.peers.set(msg.peerId, {
        connId,
        peerId: msg.peerId,
        registeredAt: now,
        lastSeenAt: now,
        messageCount: count,
      });
      room.budgets.set(msg.peerId, { count, expiresAt: now + this.roomTtlMs });
    }

    this.conns.set(connId, { roomId: msg.roomId, role: msg.role, peerId: msg.peerId });
    fx.push(
      sendFx(
        connId,
        JSON.stringify({
          type: "registered",
          roomId: msg.roomId,
          role: msg.role,
          peerId: msg.peerId,
          controlOnline: Boolean(room.control),
        }),
      ),
    );
    return fx;
  }

  private onPing(connId: string, msg: PingMessage, now: number, fx: RelayEffect[]): RelayEffect[] {
    const sender = this.conns.get(connId);
    if (!sender) return this.fail(fx, connId, "not_registered", "Must register first");
    if (sender.role !== "control") {
      return this.fail(fx, connId, "ping_control_only", "Only control may send keepalive pings");
    }
    const room = this.rooms.get(sender.roomId);
    if (!room || !room.control || room.control.connId !== connId || msg.roomId !== sender.roomId) {
      return this.fail(fx, connId, "control_replaced", "Control replaced", WS_CLOSE_NORMAL, false);
    }
    room.lastActivityAt = now;
    room.control.lastSeenAt = now;
    fx.push(sendFx(connId, JSON.stringify({ type: "pong", roomId: msg.roomId })));
    return fx;
  }

  private onSignal(
    connId: string,
    msg: OfferMessage | AnswerMessage | IceMessage | CloseMessage,
    bytes: number,
    now: number,
    fx: RelayEffect[],
  ): RelayEffect[] {
    const sender = this.conns.get(connId);
    if (!sender) return this.fail(fx, connId, "not_registered", "Must register first");
    if (msg.roomId !== sender.roomId || msg.from !== sender.peerId) {
      return this.fail(fx, connId, "sender_mismatch", "Sender mismatch");
    }
    const room = this.rooms.get(sender.roomId);
    if (!room) return this.fail(fx, connId, "room_expired", "Room expired", WS_CLOSE_NORMAL);
    room.lastActivityAt = now;
    const wire = JSON.stringify(msg);

    if (sender.role === "peer") {
      const peer = room.peers.get(sender.peerId);
      if (!peer || peer.connId !== connId) {
        return this.fail(fx, connId, "session_expired", "Session expired", WS_CLOSE_NORMAL, false);
      }
      if (!this.consumeBudget(room, peer, now, fx, connId, { roomId: msg.roomId })) return fx;
      if (msg.type === "close") {
        if (
          room.control &&
          (msg.to === undefined || msg.to === "control" || msg.to === room.control.peerId)
        ) {
          this.relayTo(room.control.connId, wire, bytes, fx);
        }
        this.evictPeer(room, peer, fx, WS_CLOSE_NORMAL, "Handshake closed");
        return fx;
      }
      if (!room.control) {
        fx.push(sendFx(connId, errJson("control_offline", { roomId: msg.roomId, to: msg.to })));
        return fx;
      }
      if (msg.to !== "control" && msg.to !== room.control.peerId) {
        this.rejectedFrames += 1;
        fx.push(sendFx(connId, errJson("invalid_target", { roomId: msg.roomId, to: msg.to })));
        return fx;
      }
      this.relayTo(room.control.connId, wire, bytes, fx);
      return fx;
    }

    if (!room.control || room.control.connId !== connId) {
      return this.fail(fx, connId, "control_replaced", "Control replaced", WS_CLOSE_NORMAL, false);
    }
    room.control.lastSeenAt = now;
    if (msg.type === "close" && msg.to === undefined) {
      for (const peer of [...room.peers.values()]) {
        this.relayTo(peer.connId, wire, bytes, fx);
        this.evictPeer(room, peer, fx, WS_CLOSE_NORMAL, "Room closed");
      }
      this.conns.delete(connId);
      room.control = undefined;
      this.rooms.delete(room.roomId);
      fx.push(closeFx(connId, WS_CLOSE_NORMAL, "Room closed"));
      return fx;
    }
    const peer = msg.to ? room.peers.get(msg.to) : undefined;
    if (!peer || !msg.to) {
      fx.push(
        sendFx(
          connId,
          errJson("peer_offline", { roomId: msg.roomId, ...(msg.to ? { to: msg.to } : {}) }),
        ),
      );
      return fx;
    }
    if (!this.consumeBudget(room, peer, now, fx, connId, { roomId: msg.roomId, to: msg.to }))
      return fx;
    this.relayTo(peer.connId, wire, bytes, fx);
    if (msg.type === "close") this.evictPeer(room, peer, fx, WS_CLOSE_NORMAL, "Handshake closed");
    return fx;
  }

  private relayTo(connId: string, payload: string, bytes: number, fx: RelayEffect[]): void {
    this.relayedMessages += 1;
    this.relayedBytes += bytes;
    fx.push(sendFx(connId, payload));
  }

  private evictPeer(
    room: RoomState,
    peer: Slot,
    fx: RelayEffect[],
    code: number,
    reason: string,
  ): void {
    room.peers.delete(peer.peerId);
    this.conns.delete(peer.connId);
    fx.push(closeFx(peer.connId, code, reason));
    if (!room.control && room.peers.size === 0) this.rooms.delete(room.roomId);
  }
}

type IpBucket = { conns: number[]; msgs: number[]; concurrent: number };

export class SlidingWindowRateLimiter {
  readonly config: RateLimitConfig;
  private readonly buckets = new Map<string, IpBucket>();

  constructor(overrides: Partial<RateLimitConfig> = {}) {
    this.config = { ...DEFAULT_RATE_LIMIT, ...overrides };
  }

  tryConnect(key: string, now: number): boolean {
    const b = this.bucket(key);
    this.trim(b.conns, now);
    if (b.concurrent >= this.config.maxConcurrent || b.conns.length >= this.config.maxConnections) {
      return false;
    }
    b.conns.push(now);
    b.concurrent += 1;
    return true;
  }

  restoreConcurrent(key: string): void {
    this.bucket(key).concurrent += 1;
  }

  releaseConnect(key: string, now?: number): void {
    const b = this.buckets.get(key);
    if (!b) return;
    b.concurrent = Math.max(0, b.concurrent - 1);
    if (now !== undefined) {
      this.trim(b.conns, now);
      this.trim(b.msgs, now);
    }
    if (b.concurrent === 0 && b.conns.length === 0 && b.msgs.length === 0) this.buckets.delete(key);
  }

  tryMessage(key: string, now: number): boolean {
    const b = this.bucket(key);
    this.trim(b.msgs, now);
    if (b.msgs.length >= this.config.maxMessages) return false;
    b.msgs.push(now);
    return true;
  }

  prune(now: number): void {
    for (const [key, b] of this.buckets) {
      this.trim(b.conns, now);
      this.trim(b.msgs, now);
      if (b.concurrent === 0 && b.conns.length === 0 && b.msgs.length === 0)
        this.buckets.delete(key);
    }
  }

  private bucket(key: string): IpBucket {
    let b = this.buckets.get(key);
    if (!b) {
      b = { conns: [], msgs: [], concurrent: 0 };
      this.buckets.set(key, b);
    }
    return b;
  }

  private trim(arr: number[], now: number): void {
    const cutoff = now - this.config.windowMs;
    let keep = 0;
    while (keep < arr.length && (arr[keep] ?? 0) <= cutoff) keep += 1;
    if (keep > 0) arr.splice(0, keep);
  }
}
