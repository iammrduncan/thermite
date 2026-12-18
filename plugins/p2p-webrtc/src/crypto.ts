import * as C from "node:crypto";
import { z } from "zod";

type S = string;
type R<T> = Readonly<T>;
export const PAIR_TOKEN_PREFIX = "thm_pair_v1_";
export const DEFAULT_SIGNALING_URL = "wss://signal.usethermite.com";
export const DEFAULT_STUN_SERVERS = [
  "stun:stun.l.google.com:19302",
  "stun:stun.cloudflare.com:3478",
] as const;

const ED_HDR = Buffer.from("302a300506032b6570032100", "hex");
const X_HDR = Buffer.from("302a300506032b656e032100", "hex");
const B64U = /^[A-Za-z0-9_-]+$/;
// L1: restrict algorithm token to [A-Za-z0-9-]+ so "|" cannot collide with transcript delimiter.
const FP_RE = /^a=fingerprint:([A-Za-z0-9-]+)\s+([0-9A-Fa-f:]+)/m;
// M1: reject control characters, DEL, and whitespace before WHATWG URL.parse strips them.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-char URL guard
export const UNSAFE_URL_CHARS_RE = /[\x00-\x1f\x7f\s]/;

export function isValidSchemeUrl(raw: S, schemes: ReadonlySet<S>): boolean {
  if (!raw || UNSAFE_URL_CHARS_RE.test(raw)) return false;
  const u = URL.parse(raw);
  return u !== null && schemes.has(u.protocol);
}

const urlOf = (sc: S) => {
  const set = new Set(sc.split(" "));
  return z.string().refine((v) => isValidSchemeUrl(v, set), "Invalid URL");
};
const key32 = z
  .string()
  .refine((v) => B64U.test(v) && Buffer.from(v, "base64url").byteLength === 32);
const H_URL = urlOf("http: https:");
const H_URL_CLEARABLE = z.union([H_URL, z.literal(""), z.null()]).optional();

export const ControlEndpointsSchema = z.object({
  lanUrl: H_URL.optional(),
  publicUrl: H_URL.optional(),
  tailscaleUrl: H_URL.optional(),
  wireguardUrl: H_URL.optional(),
  includeLocalhost: z.boolean().optional(),
});
export const ControlEndpointsPatchSchema = z.object({
  lanUrl: H_URL_CLEARABLE,
  publicUrl: H_URL_CLEARABLE,
  tailscaleUrl: H_URL_CLEARABLE,
  wireguardUrl: H_URL_CLEARABLE,
  includeLocalhost: z.boolean().optional(),
});
export const WgHintSchema = z.object({
  kind: z.enum(["wireguard", "tailscale"]),
  endpoint: z.string().min(1).max(256).optional(),
  allowedIp: z.string().min(1).max(256).optional(),
  pubKey: z.string().min(1).max(128).optional(),
  tailscaleDns: z.string().min(1).max(256).optional(),
});
export const PairTokenPayloadSchema = z.object({
  v: z.literal(1),
  controlId: z.string().min(1).max(64),
  controlPubKey: key32,
  directUrls: z.array(urlOf("http: https: ws: wss: tls: nats:")).max(16),
  wgHint: WgHintSchema.optional(),
  signalUrl: urlOf("ws: wss:"),
  enrollToken: z.string().min(4).max(256),
  expiresAt: z.number().int().positive(),
});

export type UdpPortRange = R<{ begin: number; end: number; normalized: S; singlePort: boolean }>;
const UDP_RANGE_RE = /^(\d{4,5})(?:\s*-\s*(\d{4,5}))?$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HOST_UDP_CAND_RE =
  /^(a=candidate:|candidate:)([^\s]+)\s+(\d+)\s+UDP\s+(\d+)\s+(\d{1,3}(?:\.\d{1,3}){3})\s+(\d+)\s+typ\s+host\b(.*)$/i;
export const MAX_UDP_PORT_SPAN = 256;

export function parseUdpPortRange(raw: S): UdpPortRange {
  const trimmed = raw.trim();
  const m = UDP_RANGE_RE.exec(trimmed);
  if (!m?.[1]) {
    throw new Error(
      `Invalid UDP port range "${trimmed}" (expected "PORT" or "MIN-MAX", e.g. "49160" or "49160-49191").`,
    );
  }
  const begin = Number(m[1]);
  const end = m[2] ? Number(m[2]) : begin;
  if (
    !Number.isInteger(begin) ||
    !Number.isInteger(end) ||
    begin < 1024 ||
    end > 65535 ||
    begin > end ||
    end - begin + 1 > MAX_UDP_PORT_SPAN
  ) {
    throw new Error(
      `Invalid UDP port range "${trimmed}" (expected 1024 <= MIN <= MAX <= 65535 and <= ${MAX_UDP_PORT_SPAN} ports).`,
    );
  }
  const singlePort = begin === end;
  return { begin, end, normalized: singlePort ? String(begin) : `${begin}-${end}`, singlePort };
}

export function isRoutableIpv4(raw: S | undefined): raw is S {
  if (!raw) return false;
  const m = IPV4_RE.exec(raw.trim());
  if (!m) return false;
  const octs = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octs.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (octs[0] === 0 || octs[0] === 127 || (octs[0] === 169 && octs[1] === 254)) return false;
  return true;
}

export function mirrorContainerHostCandidate(
  candidate: S,
  hostLanIp: S,
  mappedPort?: number,
): S | null {
  const ip = hostLanIp.trim();
  if (!isRoutableIpv4(ip)) return null;
  const m = HOST_UDP_CAND_RE.exec(candidate.trim());
  if (!m) return null;
  const [, prefix, foundation, comp, prioStr, candIp, portStr, rest] = m;
  if (!prefix || !foundation || !comp || !prioStr || !candIp || !portStr) return null;
  if (candIp === ip) return null;
  const prio = Number(prioStr);
  const nextPrio = Number.isFinite(prio) ? prio + 1 : 2114977792;
  const nextPort = mappedPort ?? Number(portStr);
  if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) return null;
  return `${prefix}h${foundation} ${comp} UDP ${nextPrio} ${ip} ${nextPort} typ host${rest ?? ""}`;
}

export type ControlEndpoints = R<z.infer<typeof ControlEndpointsSchema>>;
export type ControlEndpointsPatch = R<z.infer<typeof ControlEndpointsPatchSchema>>;
export type ControlNetworkConfig = R<{
  endpoints: ControlEndpoints;
  signalingUrl: S;
  turnUrl?: S;
  udpPortRange?: S;
  iceServers?: readonly S[];
}>;
export type WgHint = R<z.infer<typeof WgHintSchema>>;
export type PairTokenPayloadV1 = R<z.infer<typeof PairTokenPayloadSchema>>;
export type Ed25519Identity = R<{ publicKey: S; privateKeyB64: S; fingerprint: S }>;
type H1 = { pubKey: S; ephPub: S; nonce: S; sig: S };
export type NoiseHelloInit = R<
  H1 & { type: "noise_hello"; role: "runner"; peerId: S; pairToken?: S }
>;
export type NoiseHelloAck = R<H1 & { type: "noise_ack"; role: "control" }>;
export type NoiseInitState = R<{
  hello: NoiseHelloInit;
  ephPriv: C.KeyObject;
  localDtlsFp: S;
  remoteDtlsFp: S;
}>;
export type NoiseSessionKeys = R<{ initToResp: Buffer; respToInit: Buffer }>;
export type ChannelCipher = R<{ encrypt(p: Uint8Array): Buffer; decrypt(f: Uint8Array): Buffer }>;

export const sha256Hex = (d: S | Uint8Array): S => C.createHash("sha256").update(d).digest("hex");
export const timingSafeEqualStr = (a: S, b: S): boolean => {
  const [ba, bb] = [Buffer.from(a, "utf8"), Buffer.from(b, "utf8")];
  return ba.byteLength === bb.byteLength && C.timingSafeEqual(ba, bb);
};
const b32 = (b64: S) => {
  const b = Buffer.from(b64, "base64url");
  if (b.byteLength !== 32) throw new Error("Invalid 32-byte key.");
  return b;
};
const rawPub = (k: C.KeyObject) =>
  k.export({ format: "der", type: "spki" }).subarray(12).toString("base64url");
const impPub = (b64: S, hdr: Buffer) =>
  C.createPublicKey({ key: Buffer.concat([hdr, b32(b64)]), format: "der", type: "spki" });
const impPriv = (b64: S) =>
  C.createPrivateKey({ key: Buffer.from(b64, "base64url"), format: "der", type: "pkcs8" });

export const formatEd25519Fingerprint = (pub: S): S =>
  `ed25519:${sha256Hex(b32(pub)).slice(0, 24)}`;
export const deriveRoomId = (pub: S): S => sha256Hex(b32(pub));
export const deriveControlSecret = (privateKeyB64: S): S =>
  Buffer.from(
    C.hkdfSync(
      "sha256",
      Buffer.from(privateKeyB64, "base64url"),
      "thermite-signal-v1",
      "control-secret",
      32,
    ),
  ).toString("base64url");
export function generateEd25519Identity(): Ed25519Identity {
  const { publicKey, privateKey } = C.generateKeyPairSync("ed25519");
  const pub = rawPub(publicKey);
  const priv = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url");
  return { publicKey: pub, privateKeyB64: priv, fingerprint: formatEd25519Fingerprint(pub) };
}
export const ed25519PublicFromPrivate = (priv: S): S => rawPub(C.createPublicKey(impPriv(priv)));
export const signEd25519 = (priv: S, d: Uint8Array): S =>
  C.sign(null, d, impPriv(priv)).toString("base64url");
export function verifyEd25519(pub: S, d: Uint8Array, sig: S): boolean {
  try {
    const s = Buffer.from(sig, "base64url");
    return s.byteLength === 64 && C.verify(null, d, impPub(pub, ED_HDR), s);
  } catch {
    return false;
  }
}
export const encodePairToken = (p: PairTokenPayloadV1): S =>
  `${PAIR_TOKEN_PREFIX}${Buffer.from(JSON.stringify(PairTokenPayloadSchema.parse(p))).toString("base64url")}`;
export function decodePairToken(tok: S, o?: R<{ nowSec?: number; allowExpired?: boolean }>) {
  const t = tok.trim();
  if (!t.startsWith(PAIR_TOKEN_PREFIX)) throw new Error("Invalid pairing token prefix.");
  const body = t.slice(PAIR_TOKEN_PREFIX.length);
  if (!body || !B64U.test(body)) throw new Error("Malformed pairing token encoding.");
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw new Error("Malformed pairing token JSON.");
  }
  const r = PairTokenPayloadSchema.safeParse(raw);
  if (!r.success) throw new Error(`Invalid pairing token: ${r.error.issues[0]?.message ?? "bad"}`);
  const now = o?.nowSec ?? Math.floor(Date.now() / 1000);
  if (!o?.allowExpired && r.data.expiresAt <= now) throw new Error("Pairing token expired.");
  return r.data;
}
const boxKey = (pub: S) =>
  Buffer.from(C.hkdfSync("sha256", b32(pub), "thermite-signal-v1", "box", 32));
export function sealSignalBox(pub: S, payload: unknown): S {
  const n = C.randomBytes(12);
  const c = C.createCipheriv("chacha20-poly1305", boxKey(pub), n, { authTagLength: 16 });
  const ct = Buffer.concat([c.update(JSON.stringify(payload), "utf8"), c.final()]);
  return Buffer.concat([n, ct, c.getAuthTag()]).toString("base64url");
}
export function openSignalBox<T = Record<S, unknown>>(pub: S, box: S): T {
  const b = Buffer.from(box, "base64url");
  if (b.byteLength < 29) throw new Error("Invalid signaling box.");
  const d = C.createDecipheriv("chacha20-poly1305", boxKey(pub), b.subarray(0, 12), {
    authTagLength: 16,
  });
  d.setAuthTag(b.subarray(b.byteLength - 16));
  const pt = Buffer.concat([d.update(b.subarray(12, b.byteLength - 16)), d.final()]);
  return JSON.parse(pt.toString("utf8")) as T;
}
export const normalizeDtlsFingerprint = (alg: S, hex: S): S => {
  const a = alg.trim().toLowerCase();
  if (!/^[a-z0-9-]+$/.test(a)) throw new Error("Invalid DTLS fingerprint algorithm.");
  return `${a}:${hex.trim().toUpperCase()}`;
};
export const extractSdpFingerprint = (sdp: S | undefined | null): S | null => {
  const m = sdp ? FP_RE.exec(sdp) : null;
  return m?.[1] && m[2] ? normalizeDtlsFingerprint(m[1], m[2]) : null;
};

// L1 + C2: bind peerId, DTLS fingerprints, and pairToken hash into signed handshake transcripts.
const tx = (...parts: S[]) => Buffer.from(["thermite-p2p-v1", ...parts].join("|"), "utf8");
const deriveKeys = (ss: Buffer, t: Buffer): NoiseSessionKeys => {
  const salt = C.createHash("sha256").update(t).digest();
  const okm = Buffer.from(C.hkdfSync("sha256", ss, salt, "thermite-p2p-v1-keys", 64));
  return { initToResp: okm.subarray(0, 32), respToInit: okm.subarray(32, 64) };
};
const pairDigest = (tok: S | undefined): S => (tok ? sha256Hex(tok) : "");

export function createNoiseInit(
  o: R<{
    identity: Ed25519Identity;
    peerId: S;
    localDtlsFp: S;
    remoteDtlsFp: S;
    pairToken?: S;
  }>,
): NoiseInitState {
  const eph = C.generateKeyPairSync("x25519");
  const [ephPub, nonce] = [rawPub(eph.publicKey), C.randomBytes(16).toString("base64url")];
  const pHash = pairDigest(o.pairToken);
  const data = tx(
    "init",
    o.localDtlsFp,
    o.remoteDtlsFp,
    o.peerId,
    ephPub,
    o.identity.publicKey,
    nonce,
    pHash,
  );
  const sig = signEd25519(o.identity.privateKeyB64, data);
  const hello: NoiseHelloInit = {
    type: "noise_hello",
    role: "runner",
    peerId: o.peerId,
    pubKey: o.identity.publicKey,
    ephPub,
    nonce,
    sig,
    ...(o.pairToken ? { pairToken: o.pairToken } : {}),
  };
  return {
    hello,
    ephPriv: eph.privateKey,
    localDtlsFp: o.localDtlsFp,
    remoteDtlsFp: o.remoteDtlsFp,
  };
}
export function respondNoiseHandshake(
  o: R<{ identity: Ed25519Identity; hello: NoiseHelloInit; localDtlsFp: S; remoteDtlsFp: S }>,
) {
  const { hello: h, identity: id, localDtlsFp: lFp, remoteDtlsFp: rFp } = o;
  if (typeof h.peerId !== "string" || !h.peerId || h.peerId.length > 64)
    throw new Error("Invalid handshake peerId.");
  const pHash = pairDigest(typeof h.pairToken === "string" ? h.pairToken : undefined);
  const t1 = tx("init", rFp, lFp, h.peerId, h.ephPub, h.pubKey, h.nonce, pHash);
  if (!verifyEd25519(h.pubKey, t1, h.sig))
    throw new Error("Runner Ed25519/DTLS handshake verification failed.");
  const eph = C.generateKeyPairSync("x25519");
  const [ephPub, nonce] = [rawPub(eph.publicKey), C.randomBytes(16).toString("base64url")];
  const ss = C.diffieHellman({ privateKey: eph.privateKey, publicKey: impPub(h.ephPub, X_HDR) });
  const t2 = tx(
    "resp",
    rFp,
    lFp,
    h.peerId,
    h.ephPub,
    ephPub,
    h.pubKey,
    id.publicKey,
    h.nonce,
    nonce,
  );
  const sig = signEd25519(id.privateKeyB64, t2);
  const ack: NoiseHelloAck = {
    type: "noise_ack",
    role: "control",
    pubKey: id.publicKey,
    ephPub,
    nonce,
    sig,
  };
  const fingerprint = formatEd25519Fingerprint(h.pubKey);
  return {
    ack,
    keys: deriveKeys(ss, t2),
    peerPubKey: h.pubKey,
    peerId: h.peerId,
    fingerprint,
    ...(typeof h.pairToken === "string" && h.pairToken ? { pairToken: h.pairToken } : {}),
  };
}
export function completeNoiseHandshake(
  o: R<{ state: NoiseInitState; ack: NoiseHelloAck; expectedControlPubKey: S }>,
): NoiseSessionKeys {
  const { state: st, ack, expectedControlPubKey: pin } = o;
  if (!timingSafeEqualStr(ack.pubKey, pin)) throw new Error("Pinned controlPubKey mismatch.");
  const { hello: h, localDtlsFp: lFp, remoteDtlsFp: rFp } = st;
  const t2 = tx(
    "resp",
    lFp,
    rFp,
    h.peerId,
    h.ephPub,
    ack.ephPub,
    h.pubKey,
    pin,
    h.nonce,
    ack.nonce,
  );
  if (!verifyEd25519(pin, t2, ack.sig))
    throw new Error("Control Ed25519/DTLS fingerprint verification failed.");
  const ss = C.diffieHellman({ privateKey: st.ephPriv, publicKey: impPub(ack.ephPub, X_HDR) });
  return deriveKeys(ss, t2);
}
export function createChannelCipher(txK: Buffer, rxK: Buffer, chId: number, lbl: S): ChannelCipher {
  const aad = Buffer.from(`ch:${lbl}`, "utf8");
  let [txSeq, rxSeq] = [0n, 0n];
  const mkN = (seq: bigint) => {
    const n = Buffer.allocUnsafe(12);
    n.writeUInt32BE(chId >>> 0, 0);
    n.writeBigUInt64BE(seq, 4);
    return n;
  };
  return {
    encrypt(plain) {
      const seq = txSeq++;
      const c = C.createCipheriv("chacha20-poly1305", txK, mkN(seq), { authTagLength: 16 });
      c.setAAD(aad, { plaintextLength: plain.byteLength });
      const [ct, hdr] = [Buffer.concat([c.update(plain), c.final()]), Buffer.allocUnsafe(9)];
      hdr[0] = 1;
      hdr.writeBigUInt64BE(seq, 1);
      return Buffer.concat([hdr, c.getAuthTag(), ct]);
    },
    decrypt(frame) {
      if (frame.byteLength < 25 || frame[0] !== 1) throw new Error("Invalid encrypted DC frame.");
      const b = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
      const seq = b.readBigUInt64BE(1);
      if (seq !== rxSeq) throw new Error(`Unexpected DC frame sequence (${seq} !== ${rxSeq}).`);
      rxSeq += 1n;
      const ct = b.subarray(25);
      const d = C.createDecipheriv("chacha20-poly1305", rxK, mkN(seq), { authTagLength: 16 });
      d.setAAD(aad, { plaintextLength: ct.byteLength });
      d.setAuthTag(b.subarray(9, 25));
      return Buffer.concat([d.update(ct), d.final()]);
    },
  };
}
