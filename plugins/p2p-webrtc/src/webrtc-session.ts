import * as NDC from "node-datachannel";
import * as K from "./crypto.ts";

type S = string;
type R<T> = Readonly<T>;
export const P2P_CHANNELS = ["control-rpc", "nats", "git-http"] as const;
export type P2pChannelName = (typeof P2P_CHANNELS)[number];
export const [MAX_CHUNK_BYTES, HTTP_BODY_CHUNK, LOW_WATER_BYTES, HIGH_WATER_BYTES] = [
  16_384, 16_000, 65_536, 262_144,
];
export const HTTP_FRAME = {
  REQ_HEAD: 1,
  REQ_BODY: 2,
  REQ_END: 3,
  RES_HEAD: 4,
  RES_BODY: 5,
  RES_END: 6,
  RST: 7,
} as const;
const MAX_EARLY_ENC = 32;
const MAX_PRE_QUEUE = 256;
const MAX_HTTP_FRAME_BYTES = 1024 * 1024;
const WS_SCH = new Set(["ws:", "wss:"]);

export type HttpFrame = R<{ streamId: number; kind: number; payload: Buffer }>;
export type PeerSignalHooks = R<{
  onLocalDescription: (sdp: S, type: "offer" | "answer") => void;
  onLocalCandidate: (candidate: S, mid: S) => void;
}>;
export type PeerVerifyInfo = R<{
  peerId: S;
  peerPubKey: S;
  fingerprint: S;
  pairToken?: S;
}>;
type O1 = {
  role: "offerer" | "answerer";
  peerName: S;
  identity: K.Ed25519Identity;
  peerId: S;
  pairToken?: S;
};
type O2 = {
  expectedControlPubKey?: S;
  onVerifyPeer?: (info: PeerVerifyInfo) => void | Promise<void>;
};
type O3 = {
  iceServers?: readonly S[];
  turnUrl?: S;
  bindAddress?: S;
  udpPortRange?: S;
  enableIceUdpMux?: boolean;
  iceTimeoutMs?: number;
};
export type PeerSessionOptions = R<
  O1 & O2 & O3 & { signals: PeerSignalHooks; onClose?: () => void }
>;
export type WebRtcPeerSession = R<{
  readonly role: "offerer" | "answerer";
  readonly ready: Promise<PeerVerifyInfo>;
  setRemoteDescription(sdp: S, type: "offer" | "answer"): void;
  addRemoteCandidate(candidate: S, mid: S): void;
  bufferedAmount(ch: P2pChannelName): number;
  isChannelOpen(ch: P2pChannelName): boolean;
  send(ch: P2pChannelName, data: Uint8Array): void;
  sendPaced(ch: P2pChannelName, data: Uint8Array): Promise<void>;
  onMessage(ch: P2pChannelName, fn: (data: Buffer) => void): void;
  onChannelClose(ch: P2pChannelName, fn: () => void): void;
  onBufferedAmountLow(ch: P2pChannelName, fn: () => void): void;
  abort(err: Error): void;
  close(cleanupWhenIdle?: boolean): Promise<void>;
}>;

const CH_IDS: Record<P2pChannelName, number> = { "control-rpc": 1, nats: 2, "git-http": 3 };
const SCTP = {
  sendBufferSize: 262_144,
  recvBufferSize: 262_144,
  maxBurst: 4,
  initialCongestionWindow: 10,
  minRetransmitTimeout: 50,
  initialRetransmitTimeout: 100,
} as const;
let [nativeReady, activePeers] = [false, 0];

function ensureInit() {
  if (nativeReady) return;
  NDC.initLogger("Fatal", () => {});
  NDC.setSctpSettings(SCTP);
  nativeReady = true;
}
export const getActivePeerCount = () => activePeers;
export function cleanupIfIdle(): boolean {
  if (activePeers > 0 || !nativeReady) return false;
  NDC.cleanup();
  nativeReady = false;
  return true;
}
export function cleanupWebRtcRuntime(): void {
  if (!nativeReady) return;
  NDC.cleanup();
  nativeReady = false;
}
export function encodeHttpFrame(streamId: number, kind: number, payload?: Uint8Array): Buffer {
  const b = payload
    ? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
    : Buffer.alloc(0);
  const out = Buffer.allocUnsafe(9 + b.byteLength);
  out.writeUInt32BE(streamId >>> 0, 0);
  out[4] = kind & 0xff;
  out.writeUInt32BE(b.byteLength >>> 0, 5);
  b.copy(out, 9);
  return out;
}
export function decodeHttpFrame(buf: Uint8Array): HttpFrame {
  if (buf.byteLength < 9) throw new Error("Truncated HTTP-over-DC frame.");
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const [streamId, kind, len] = [b.readUInt32BE(0), b[4] ?? 0, b.readUInt32BE(5)];
  if (b.byteLength !== 9 + len) throw new Error("Malformed HTTP-over-DC frame length.");
  return { streamId, kind, payload: b.subarray(9) };
}

// H6: stream-buffered HTTP-over-DC reassembler handles frames > 16 KiB split across SCTP chunks.
export function createHttpFrameParser(
  onFrame: (f: HttpFrame) => void,
  onError?: (err: Error) => void,
  maxBytes = MAX_HTTP_FRAME_BYTES,
) {
  let acc: Buffer = Buffer.alloc(0);
  return {
    push(chunk: Uint8Array) {
      const b = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      acc = acc.byteLength ? Buffer.concat([acc, b]) : b;
      while (acc.byteLength >= 9) {
        const len = acc.readUInt32BE(5);
        if (len > maxBytes) {
          acc = Buffer.alloc(0);
          onError?.(new Error(`HTTP-over-DC frame exceeds limit (${len} > ${maxBytes}).`));
          return;
        }
        if (acc.byteLength < 9 + len) return;
        const streamId = acc.readUInt32BE(0);
        const kind = acc[4] ?? 0;
        const payload = Buffer.from(acc.subarray(9, 9 + len));
        acc = acc.subarray(9 + len);
        onFrame({ streamId, kind, payload });
      }
    },
    reset() {
      acc = Buffer.alloc(0);
    },
  };
}

// C1 + M1: include roomId in URL path/query for Cloudflare Worker SignalRoomDO routing.
export function normalizeSignalUrl(raw: S, roomId?: S): S {
  const trimmed = raw.trim();
  if (!K.isValidSchemeUrl(trimmed, WS_SCH)) throw new Error(`Invalid signaling URL.`);
  const u = new URL(trimmed);
  let path = u.pathname.replace(/\/+$/, "");
  if (!path) path = "/signal";
  if (roomId) {
    const qRoom = u.searchParams.get("roomId") ?? u.searchParams.get("room");
    if (qRoom) {
      if (qRoom !== roomId) {
        u.searchParams.delete("room");
        u.searchParams.set("roomId", roomId);
      }
    } else if (!path.endsWith(`/${roomId}`)) {
      path = `${path}/${roomId}`;
    }
  }
  u.pathname = path;
  return u.href;
}

const toBuf = (m: S | Buffer | ArrayBuffer) =>
  Buffer.isBuffer(m) ? m : typeof m === "string" ? Buffer.from(m, "utf8") : Buffer.from(m);
const toErr = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));
const NON_ROUTABLE_HOST_CAND_RE =
  /\s(?:127\.\d+\.\d+\.\d+|169\.254\.\d+\.\d+|::1|fe80:[0-9a-f:]+)\s+\d+\s+typ\s+host\b/i;

function shouldSendCandidate(candidate: S, bindAddress?: S): boolean {
  if (bindAddress) return true;
  return !NON_ROUTABLE_HOST_CAND_RE.test(candidate);
}

export function buildRtcConfig(
  opts: R<{
    iceServers?: readonly S[];
    turnUrl?: S;
    bindAddress?: S;
    udpPortRange?: S;
    enableIceUdpMux?: boolean;
  }>,
): NDC.RtcConfig {
  const iceServers = [
    ...(opts.iceServers ?? (opts.bindAddress ? [] : K.DEFAULT_STUN_SERVERS)),
    ...(opts.turnUrl ? [opts.turnUrl] : []),
  ];
  const range = opts.udpPortRange ? K.parseUdpPortRange(opts.udpPortRange) : undefined;
  const mux = opts.enableIceUdpMux ?? (range ? range.singlePort : undefined);
  return {
    iceServers,
    disableAutoNegotiation: true,
    ...(opts.bindAddress ? { bindAddress: opts.bindAddress } : {}),
    ...(range ? { portRangeBegin: range.begin, portRangeEnd: range.end } : {}),
    ...(mux !== undefined ? { enableIceUdpMux: mux } : {}),
  };
}

export function createWebRtcPeerSession(opts: PeerSessionOptions): WebRtcPeerSession {
  ensureInit();
  const cfg = buildRtcConfig(opts);
  const pc = new NDC.PeerConnection(opts.peerName, cfg);
  activePeers += 1;

  const dcs = new Map<P2pChannelName, NDC.DataChannel>();
  const openSet = new Set<P2pChannelName>();
  const onMsg = new Map<P2pChannelName, (d: Buffer) => void>();
  const onEnd = new Map<P2pChannelName, () => void>();
  const onLow = new Map<P2pChannelName, (() => void)[]>();
  const earlyEnc = new Map<P2pChannelName, Buffer[]>();
  const preQ = new Map<P2pChannelName, Buffer[]>();
  const lowWait = new Map<P2pChannelName, (() => void)[]>();
  const pendingCands: { candidate: S; mid: S }[] = [];
  let ciphers: Record<P2pChannelName, K.ChannelCipher> | null = null;
  let [remoteSet, started, helloSeen, closed] = [false, false, false, false];
  let localSdp: S | null = null;
  let initSt: K.NoiseInitState | null = null;
  let pendingHello: K.NoiseHelloInit | null = null;
  let info: PeerVerifyInfo | null = null;
  let [iceState, peerState, gatheringState] = ["new", "new", "new"];

  let resReady!: (v: PeerVerifyInfo) => void;
  let rejReady!: (e: Error) => void;
  const ready = new Promise<PeerVerifyInfo>((res, rej) => {
    [resReady, rejReady] = [res, rej];
  });
  ready.catch(() => {});
  const timeout = opts.iceTimeoutMs ?? 15_000;
  const timer = setTimeout(
    () =>
      fail(
        new Error(
          `WebRTC ICE timed out (${timeout}ms; ice=${iceState}, peer=${peerState}, gather=${gatheringState}).`,
        ),
      ),
    timeout,
  );
  timer.unref();

  const wake = (ch: P2pChannelName) => {
    for (const fn of lowWait.get(ch)?.splice(0) ?? []) fn();
    for (const fn of onLow.get(ch) ?? []) fn();
  };
  const fail = (err: Error) => {
    clearTimeout(timer);
    if (!info) rejReady(err);
    void closeSession(false);
  };
  const dtlsFps = () => {
    const local = K.extractSdpFingerprint(localSdp ?? pc.localDescription()?.sdp);
    let remote: S | null = null;
    try {
      const fp = pc.remoteFingerprint();
      if (fp?.algorithm && fp.value) remote = K.normalizeDtlsFingerprint(fp.algorithm, fp.value);
    } catch {}
    remote ??= K.extractSdpFingerprint(pc.remoteDescription()?.sdp);
    if (!local || !remote) throw new Error("Missing DTLS fingerprints.");
    return { local, remote };
  };
  const setCiphers = (keys: K.NoiseSessionKeys) => {
    const [tx, rx] =
      opts.role === "offerer"
        ? [keys.initToResp, keys.respToInit]
        : [keys.respToInit, keys.initToResp];
    ciphers = {
      "control-rpc": K.createChannelCipher(tx, rx, CH_IDS["control-rpc"], "control-rpc"),
      nats: K.createChannelCipher(tx, rx, CH_IDS.nats, "nats"),
      "git-http": K.createChannelCipher(tx, rx, CH_IDS["git-http"], "git-http"),
    };
  };
  const deliver = (ch: P2pChannelName, plain: Buffer) => {
    const fn = onMsg.get(ch);
    if (fn) fn(plain);
    else {
      const q = preQ.get(ch) ?? [];
      if (q.length >= MAX_PRE_QUEUE)
        return fail(new Error(`Receive queue limit exceeded (${ch}).`));
      q.push(plain);
      preQ.set(ch, q);
    }
  };
  // H5: decrypt earlyEnc BEFORE setting info = v so bad pre-handshake frames reject `ready`.
  const finish = (v: PeerVerifyInfo) => {
    clearTimeout(timer);
    const cs = ciphers;
    const decrypted: Array<[P2pChannelName, Buffer]> = [];
    try {
      if (cs) {
        for (const ch of P2P_CHANNELS) {
          for (const f of earlyEnc.get(ch) ?? []) decrypted.push([ch, cs[ch].decrypt(f)]);
          earlyEnc.delete(ch);
        }
      }
    } catch (e) {
      fail(toErr(e));
      return;
    }
    info = v;
    resReady(v);
    for (const [ch, plain] of decrypted) deliver(ch, plain);
  };
  const sendHs = (m: unknown) =>
    dcs
      .get("control-rpc")
      ?.sendMessageBinary(Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify(m))]));

  const startOfferer = () => {
    if (opts.role !== "offerer" || started || openSet.size < P2P_CHANNELS.length) return;
    started = true;
    try {
      const { local, remote } = dtlsFps();
      initSt = K.createNoiseInit({
        identity: opts.identity,
        peerId: opts.peerId,
        localDtlsFp: local,
        remoteDtlsFp: remote,
        ...(opts.pairToken ? { pairToken: opts.pairToken } : {}),
      });
      sendHs(initSt.hello);
    } catch (e) {
      fail(toErr(e));
    }
  };
  const handleHello = (hello: K.NoiseHelloInit) => {
    if (openSet.size < P2P_CHANNELS.length) {
      pendingHello = hello;
      return;
    }
    void (async () => {
      try {
        const { local, remote } = dtlsFps();
        const r = K.respondNoiseHandshake({
          identity: opts.identity,
          hello,
          localDtlsFp: local,
          remoteDtlsFp: remote,
        });
        const v: PeerVerifyInfo = {
          peerId: r.peerId,
          peerPubKey: r.peerPubKey,
          fingerprint: r.fingerprint,
          ...(r.pairToken ? { pairToken: r.pairToken } : {}),
        };
        await opts.onVerifyPeer?.(v);
        if (closed) return;
        setCiphers(r.keys);
        sendHs(r.ack);
        finish(v);
      } catch (e) {
        fail(toErr(e));
      }
    })();
  };
  const onFrame = (ch: P2pChannelName, raw: S | Buffer | ArrayBuffer) => {
    if (closed) return;
    const f = toBuf(raw);
    if (!f.byteLength) return;
    if (ch === "control-rpc" && f[0] === 0 && !ciphers) {
      try {
        const m = JSON.parse(f.subarray(1).toString("utf8")) as K.NoiseHelloInit | K.NoiseHelloAck;
        if (opts.role === "answerer" && m.type === "noise_hello") {
          // H5: reject duplicate concurrent noise_hello while onVerifyPeer is in-flight.
          if (helloSeen) throw new Error("Duplicate noise_hello handshake.");
          helloSeen = true;
          return handleHello(m);
        }
        if (
          opts.role === "offerer" &&
          m.type === "noise_ack" &&
          initSt &&
          opts.expectedControlPubKey
        ) {
          if (helloSeen) throw new Error("Duplicate noise_ack handshake.");
          helloSeen = true;
          const pin = opts.expectedControlPubKey;
          setCiphers(
            K.completeNoiseHandshake({ state: initSt, ack: m, expectedControlPubKey: pin }),
          );
          const fp = K.formatEd25519Fingerprint(m.pubKey);
          return finish({ peerId: opts.peerId, peerPubKey: m.pubKey, fingerprint: fp });
        }
        throw new Error("Unexpected handshake message.");
      } catch (e) {
        return fail(toErr(e));
      }
    }
    if (!ciphers) {
      const q = earlyEnc.get(ch) ?? [];
      if (q.length >= MAX_EARLY_ENC) return fail(new Error("Pre-handshake buffer limit exceeded."));
      q.push(f);
      earlyEnc.set(ch, q);
      return;
    }
    try {
      deliver(ch, ciphers[ch].decrypt(f));
    } catch (e) {
      fail(toErr(e));
    }
  };
  const attach = (ch: P2pChannelName, dc: NDC.DataChannel) => {
    dcs.set(ch, dc);
    dc.setBufferedAmountLowThreshold(LOW_WATER_BYTES);
    dc.onBufferedAmountLow(() => wake(ch));
    dc.onMessage((m) => onFrame(ch, m));
    dc.onClosed(() => {
      openSet.delete(ch);
      wake(ch);
      if (!info && !closed) fail(new Error(`Peer closed "${ch}" during handshake.`));
      onEnd.get(ch)?.();
    });
    dc.onError(() => wake(ch));
    const opened = () => {
      if (closed) return;
      openSet.add(ch);
      startOfferer();
      if (pendingHello && openSet.size === P2P_CHANNELS.length) {
        const h = pendingHello;
        pendingHello = null;
        handleHello(h);
      }
    };
    if (dc.isOpen()) opened();
    else dc.onOpen(opened);
  };

  // L2: decrement activePeers if constructor tail throws.
  try {
    pc.onLocalDescription((sdp, t) => {
      if (closed || (t !== "offer" && t !== "answer")) return;
      localSdp = sdp;
      opts.signals.onLocalDescription(sdp, t);
    });
    pc.onLocalCandidate((c, mid) => {
      if (!closed && c && shouldSendCandidate(c, opts.bindAddress))
        opts.signals.onLocalCandidate(c, mid);
    });
    pc.onGatheringStateChange((st) => {
      gatheringState = st;
    });
    pc.onIceStateChange((st) => {
      iceState = st;
      if (st === "failed" && !info) fail(new Error(`ICE failed (peer=${peerState}).`));
    });
    pc.onStateChange((st) => {
      peerState = st;
      if ((st === "failed" || st === "closed") && !info)
        fail(new Error(`Peer ${st} (ice=${iceState}).`));
    });

    if (opts.role === "offerer") {
      for (const ch of P2P_CHANNELS) attach(ch, pc.createDataChannel(ch, { unordered: false }));
      pc.setLocalDescription("offer");
    } else {
      pc.onDataChannel((dc) => {
        const lbl = dc.getLabel() as P2pChannelName;
        if (P2P_CHANNELS.includes(lbl)) attach(lbl, dc);
        else dc.close();
      });
    }
  } catch (err) {
    clearTimeout(timer);
    activePeers = Math.max(0, activePeers - 1);
    for (const dc of dcs.values()) {
      try {
        dc.close();
      } catch {}
    }
    try {
      pc.close();
    } catch {}
    throw err;
  }

  async function closeSession(cleanupWhenIdle = false): Promise<void> {
    if (closed) {
      if (cleanupWhenIdle) cleanupIfIdle();
      return;
    }
    closed = true;
    clearTimeout(timer);
    if (!info) rejReady(new Error("WebRTC session closed."));
    for (const ch of P2P_CHANNELS) wake(ch);
    for (const dc of dcs.values()) {
      try {
        dc.close();
      } catch {}
    }
    dcs.clear();
    try {
      pc.close();
    } catch {}
    activePeers = Math.max(0, activePeers - 1);
    opts.onClose?.();
    if (cleanupWhenIdle) cleanupIfIdle();
  }
  const sendChunk = (ch: P2pChannelName, slice: Uint8Array) => {
    const dc = dcs.get(ch);
    if (closed || !dc?.isOpen() || !ciphers) throw new Error(`DataChannel "${ch}" not open.`);
    dc.sendMessageBinary(ciphers[ch].encrypt(slice)); // false = queued (backpressure), NOT error.
  };

  return {
    role: opts.role,
    ready,
    setRemoteDescription(sdp, type) {
      if (closed) return;
      pc.setRemoteDescription(sdp, type);
      remoteSet = true;
      for (const c of pendingCands.splice(0)) pc.addRemoteCandidate(c.candidate, c.mid);
      if (opts.role === "answerer" && type === "offer") pc.setLocalDescription("answer");
    },
    addRemoteCandidate(candidate, mid) {
      if (closed || !candidate) return;
      if (!remoteSet) pendingCands.push({ candidate, mid });
      else pc.addRemoteCandidate(candidate, mid);
    },
    bufferedAmount: (ch) => dcs.get(ch)?.bufferedAmount() ?? 0,
    isChannelOpen: (ch) => Boolean(!closed && dcs.get(ch)?.isOpen()),
    send(ch, data) {
      for (let i = 0; i < data.byteLength; i += MAX_CHUNK_BYTES)
        sendChunk(ch, data.subarray(i, i + MAX_CHUNK_BYTES));
    },
    async sendPaced(ch, data) {
      for (let i = 0; i < data.byteLength; i += MAX_CHUNK_BYTES) {
        // L2: while loop re-checks watermark across concurrent writers.
        while (
          !closed &&
          dcs.get(ch)?.isOpen() &&
          (dcs.get(ch)?.bufferedAmount() ?? 0) >= HIGH_WATER_BYTES
        ) {
          await new Promise<void>((r) => lowWait.set(ch, [...(lowWait.get(ch) ?? []), r]));
        }
        if (closed || !dcs.get(ch)?.isOpen()) throw new Error(`DataChannel "${ch}" closed.`);
        sendChunk(ch, data.subarray(i, i + MAX_CHUNK_BYTES));
        const rem = i + MAX_CHUNK_BYTES < data.byteLength;
        if (rem && (dcs.get(ch)?.bufferedAmount() ?? 0) >= LOW_WATER_BYTES) {
          await new Promise<void>((r) => setImmediate(r));
        }
      }
    },
    onMessage(ch, fn) {
      onMsg.set(ch, fn);
      for (const m of preQ.get(ch) ?? []) fn(m);
      preQ.delete(ch);
    },
    onChannelClose: (ch, fn) => void onEnd.set(ch, fn),
    onBufferedAmountLow: (ch, fn) => void onLow.set(ch, [...(onLow.get(ch) ?? []), fn]),
    abort: (err) => fail(err),
    close: closeSession,
  };
}
