import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";
import { definePluginAction, resolveInstallUrls } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import * as P from "@thermite/core/plugin";
import { WebSocket } from "ws";
import { z } from "zod";
import { attachControlBridges, type ControlBridgeHandle } from "./control-bridge.ts";
import * as K from "./crypto.ts";
import * as W from "./webrtc-session.ts";

export * from "./control-bridge.ts";
export * from "./crypto.ts";
export * from "./runner-adapter.ts";
export * from "./webrtc-session.ts";

type S = string;
type R<T> = Readonly<T>;
const [execP, Z, NN] = [promisify(execFile), z.string(), z.number().int().nonnegative()];
const [WS_SCH, TURN_SCH] = [new Set(["ws:", "wss:"]), new Set(["turn:", "turns:"])];
const MAX_PENDING_OFFERS = 32;
const PENDING_OFFER_TTL_MS = 15_000;

const DetOut = z.object({
  lanUrls: z.array(Z),
  containerBridgeUrls: z.array(Z).optional(),
  hostLanIp: Z.optional(),
  publicUrl: Z.optional(),
  tailscaleUrl: Z.optional(),
  wireguardUrl: Z.optional(),
  localhostUrl: Z,
});
const StatusOut = z.object({
  controlId: Z,
  controlPubKey: Z,
  fingerprint: Z,
  roomId: Z,
  endpoints: K.ControlEndpointsSchema,
  signalingUrl: Z,
  turnUrl: Z.optional(),
  udpPortRange: Z.optional(),
  inContainer: z.boolean().optional(),
  signalingConnected: z.boolean(),
  activePeers: NN,
  pairedPeers: NN,
  detectedEndpoints: DetOut,
});
const PeerOut = z.object({
  peerId: Z,
  machineId: Z.optional(),
  label: Z,
  fingerprint: Z,
  lastTransport: Z.optional(),
  lastSeenAt: Z.optional(),
  revokedAt: Z.optional(),
  connected: z.boolean(),
  createdAt: Z,
});
const PairOut = z.object({
  tokenId: Z,
  pairToken: Z,
  label: Z,
  controlId: Z,
  controlPubKey: Z,
  signalUrl: Z,
  directUrls: z.array(Z),
  expiresAt: Z,
  joinScriptUrl: Z.optional(),
  appTarballUrl: Z.optional(),
  freshCommand: Z,
  cliCommand: Z,
});
const NetIn = z.object({
  endpoints: K.ControlEndpointsPatchSchema.optional(),
  signalingUrl: Z.max(512).optional(),
  turnUrl: Z.max(512).nullable().optional(),
  udpPortRange: Z.max(32).nullable().optional(),
});
const NetOut = z.object({
  endpoints: K.ControlEndpointsSchema,
  signalingUrl: Z,
  turnUrl: Z.optional(),
  udpPortRange: Z.optional(),
});

export type DetectedEndpoints = R<z.infer<typeof DetOut>>;
export type P2pStatus = R<z.infer<typeof StatusOut>>;
export type P2pPeerSummary = R<z.infer<typeof PeerOut>>;
type PO1 = {
  signalingUrl?: S;
  turnUrl?: S;
  udpPortRange?: S;
  iceServers?: readonly S[];
  bindAddress?: S;
};
type PO2 = { natsWsUrl?: S; fetchImpl?: typeof fetch; connectSignalingOnStart?: boolean };
type PO3 = {
  disableOverlayProbe?: boolean;
  inContainer?: boolean;
  hostLanIp?: S;
  mintJoinToken?: (label: S, ttl: number) => Promise<{ tokenId: S; token: S; expiresAt: S }>;
};
export type P2pWebrtcPluginOptions = R<PO1 & PO2 & PO3>;

export const P2P_WEBRTC_MANIFEST: P.PluginManifest = P.parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);
const INIT_SQL = readFileSync(new URL("../migrations/001_init.sql", import.meta.url), "utf8");
const UI_CLIENT_JS = readFileSync(new URL("../ui/client.mjs", import.meta.url), "utf8");
const Q_PEER_INSERT =
  "INSERT INTO plugin_p2p_webrtc.peers (peer_id,label,public_key,fingerprint,last_transport,last_seen_at) VALUES ($1,$2,$3,$4,$5,NOW()) ON CONFLICT (public_key) DO UPDATE SET last_transport=EXCLUDED.last_transport,last_seen_at=NOW()";
const Q_CFG_UPSERT =
  "INSERT INTO plugin_p2p_webrtc.config (key,value_json,updated_at) VALUES ($1,$2::jsonb,NOW()) ON CONFLICT (key) DO UPDATE SET value_json=EXCLUDED.value_json,updated_at=NOW()";

const qSql = <T extends Record<S, unknown>>(sql: P.PluginSql, q: S, p?: readonly unknown[]) => {
  if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe().");
  return sql.unsafe<T>(q, p);
};
const assertUrl = (raw: S, sc: Set<S>, f: S) => {
  const t = raw.trim();
  if (!K.isValidSchemeUrl(t, sc)) throw new ThermiteError("VALIDATION_ERROR", `Invalid ${f} URL.`);
  return t;
};
const denyWebPairing = (wp: boolean | undefined, act: S) => {
  if (wp) throw new ThermiteError("FORBIDDEN", `Admin action "${act}" is blocked via web pairing.`);
};
const peerIdForPubKey = (pubKey: S): S => `peer_${K.sha256Hex(pubKey).slice(0, 16)}`;

// H7: explicit null or "" clears previously saved Control endpoints cleanly.
function mergeEndpoints(
  cur: K.ControlEndpoints,
  patch?: K.ControlEndpointsPatch,
): K.ControlEndpoints {
  if (!patch) return cur;
  const next: Record<S, unknown> = { ...cur };
  for (const k of ["lanUrl", "publicUrl", "tailscaleUrl", "wireguardUrl"] as const) {
    const v = patch[k];
    if (v === null || v === "") delete next[k];
    else if (v !== undefined) next[k] = v;
  }
  if (patch.includeLocalhost !== undefined) next.includeLocalhost = patch.includeLocalhost;
  return K.ControlEndpointsSchema.parse(next);
}

const UNEXPANDED_ENV_RE = /^\$\{[^}]+\}$/;
const cleanEnvVal = (raw?: S): S | undefined => {
  const trimmed = raw?.trim();
  return !trimmed || UNEXPANDED_ENV_RE.test(trimmed) ? undefined : trimmed;
};

const assertUdpRange = (raw: S): S => {
  try {
    return K.parseUdpPortRange(raw).normalized;
  } catch (err) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      err instanceof Error ? err.message : "Invalid UDP port range.",
    );
  }
};

const parseOptionalUdpRange = (raw: S | undefined, source: S): S | undefined => {
  const cleaned = cleanEnvVal(raw);
  if (!cleaned) return undefined;
  try {
    return K.parseUdpPortRange(cleaned).normalized;
  } catch (err) {
    console.warn(
      `[p2p-webrtc] ignoring invalid ${source}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
};

export function isContainerEnvironment(
  o?: R<{ existsSyncImpl?: (p: S) => boolean; env?: R<Record<S, S | undefined>> }>,
): boolean {
  const env = o?.env ?? process.env;
  const flag = env.THERMITE_IN_CONTAINER?.trim().toLowerCase();
  if (flag === "1" || flag === "true") return true;
  if (flag === "0" || flag === "false") return false;
  const exists = o?.existsSyncImpl ?? existsSync;
  return exists("/.dockerenv") || exists("/run/.containerenv");
}

export async function detectLocalEndpoints(
  localUrl: S,
  o?: R<{
    disableOverlayProbe?: boolean;
    inContainer?: boolean;
    networkInterfacesImpl?: typeof networkInterfaces;
    existsSyncImpl?: (p: S) => boolean;
    env?: R<Record<S, S | undefined>>;
  }>,
): Promise<DetectedEndpoints> {
  const base = URL.parse(localUrl) ?? new URL("http://127.0.0.1:8800");
  const port = base.port || (base.protocol === "https:" ? "443" : "80");
  const env = o?.env ?? process.env;
  const inContainer =
    o?.inContainer ?? isContainerEnvironment({ existsSyncImpl: o?.existsSyncImpl, env });
  const lanUrls: S[] = [];
  const containerBridgeUrls: S[] = [];
  const ifaces = (o?.networkInterfacesImpl ?? networkInterfaces)();
  for (const list of Object.values(ifaces)) {
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal || a.address.startsWith("169.254.")) continue;
      const u = `http://${a.address}:${port}`;
      if (inContainer) {
        if (!containerBridgeUrls.includes(u)) containerBridgeUrls.push(u);
      } else if (!lanUrls.includes(u)) {
        lanUrls.push(u);
      }
    }
  }
  const publicUrl = cleanEnvVal(env.THERMITE_PUBLIC_URL);
  const rawHostLanIp = cleanEnvVal(env.THERMITE_HOST_LAN_IP);
  const hostLanIp = K.isRoutableIpv4(rawHostLanIp) ? rawHostLanIp : undefined;
  let [tailscaleUrl, wireguardUrl]: [S | undefined, S | undefined] = [undefined, undefined];
  if (!o?.disableOverlayProbe) {
    try {
      const raw = (await execP("tailscale", ["status", "--json"], { timeout: 750 })).stdout;
      const st = JSON.parse(raw) as { BackendState?: S; Self?: { DNSName?: S } };
      const dns = st.BackendState === "Running" ? st.Self?.DNSName?.replace(/\.+$/, "") : undefined;
      if (dns) tailscaleUrl = `http://${dns}:${port}`;
    } catch {}
    try {
      const wg = (await execP("wg", ["show", "interfaces"], { timeout: 750 })).stdout
        .trim()
        .split(/\s+/)[0];
      const ip = wg
        ? ifaces[wg]?.find((a) => a.family === "IPv4" && !a.internal)?.address
        : undefined;
      if (ip) wireguardUrl = `http://${ip}:${port}`;
    } catch {}
  }
  return {
    lanUrls,
    ...(containerBridgeUrls.length ? { containerBridgeUrls } : {}),
    ...(hostLanIp ? { hostLanIp } : {}),
    ...(publicUrl ? { publicUrl } : {}),
    ...(tailscaleUrl ? { tailscaleUrl } : {}),
    ...(wireguardUrl ? { wireguardUrl } : {}),
    localhostUrl: localUrl.replace(/\/+$/, ""),
  };
}

export function directAndHint(
  ep: K.ControlEndpoints,
  localUrl: S,
): { directUrls: S[]; wgHint?: K.WgHint } {
  const directUrls = [
    ep.lanUrl,
    ep.publicUrl,
    ep.includeLocalhost ? localUrl.replace(/\/+$/, "") : undefined,
  ].filter((x): x is S => Boolean(x));
  const wgHint: K.WgHint | undefined =
    ep.tailscaleUrl || ep.wireguardUrl
      ? {
          kind: ep.tailscaleUrl ? "tailscale" : "wireguard",
          ...(ep.tailscaleUrl ? { tailscaleDns: ep.tailscaleUrl } : {}),
          ...(ep.wireguardUrl ? { allowedIp: ep.wireguardUrl } : {}),
        }
      : undefined;
  return wgHint ? { directUrls, wgHint } : { directUrls };
}

export function createP2pWebrtcPlugin(opts?: P2pWebrtcPluginOptions): {
  manifest: P.PluginManifest;
  setup: P.PluginSetup;
} {
  const setup: P.PluginSetup = async (t: P.PluginApi) => {
    for (const st of INIT_SQL.split(";")
      .map((s) => s.trim())
      .filter(Boolean))
      await qSql(t.sql, st);
    const savedId = await t.secrets.get("control_identity_v1");
    let controlId: S;
    let identity: K.Ed25519Identity;
    if (savedId) {
      const p = JSON.parse(savedId) as { controlId: S } & K.Ed25519Identity;
      controlId = p.controlId;
      const fp = p.fingerprint ?? K.formatEd25519Fingerprint(p.publicKey);
      identity = { publicKey: p.publicKey, privateKeyB64: p.privateKeyB64, fingerprint: fp };
    } else {
      controlId = `ctrl_${randomBytes(6).toString("hex")}`;
      identity = K.generateEd25519Identity();
      await t.secrets.set("control_identity_v1", JSON.stringify({ controlId, ...identity }));
    }
    const roomId = K.deriveRoomId(identity.publicKey);
    // Deterministic secret bound to Control's persisted Ed25519 private key so restarts
    // can cleanly replace a stale signaling slot without allowing unauthorized takeover.
    const controlSecret = K.deriveControlSecret(identity.privateKeyB64);
    const defSig =
      opts?.signalingUrl ?? (t.settings.signalingUrl?.trim() || K.DEFAULT_SIGNALING_URL);
    const defTurn = opts?.turnUrl ?? (t.settings.turnUrl?.trim() || undefined);
    const rawDefUdp =
      opts?.udpPortRange ??
      cleanEnvVal(t.settings.udpPortRange) ??
      cleanEnvVal(process.env.THERMITE_P2P_UDP_PORT_RANGE) ??
      cleanEnvVal(process.env.THERMITE_P2P_UDP_PORT);
    const defUdpRange = parseOptionalUdpRange(rawDefUdp, "udpPortRange");
    const rawHostLanIp =
      cleanEnvVal(opts?.hostLanIp) ?? cleanEnvVal(process.env.THERMITE_HOST_LAN_IP);
    const envHostLanIp = K.isRoutableIpv4(rawHostLanIp) ? rawHostLanIp : undefined;
    const rawHostUdpPort = cleanEnvVal(process.env.THERMITE_P2P_UDP_PUBLIC_PORT);
    const parsedHostUdpPort = rawHostUdpPort ? Number(rawHostUdpPort) : undefined;
    const hostUdpPort =
      parsedHostUdpPort !== undefined &&
      Number.isInteger(parsedHostUdpPort) &&
      parsedHostUdpPort >= 1024 &&
      parsedHostUdpPort <= 65535
        ? parsedHostUdpPort
        : undefined;
    const resolveHostLanIp = (): S | undefined => {
      if (envHostLanIp) return envHostLanIp;
      const lanHost = net.endpoints.lanUrl ? URL.parse(net.endpoints.lanUrl)?.hostname : undefined;
      return K.isRoutableIpv4(lanHost) ? lanHost : undefined;
    };
    const bindAddress = opts?.bindAddress ?? (cleanEnvVal(t.settings.bindAddress) || undefined);
    const parsedStuns = t.settings.stunServers
      ?.split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    const stuns =
      opts?.iceServers ??
      (parsedStuns && parsedStuns.length > 0 ? parsedStuns : K.DEFAULT_STUN_SERVERS);

    const cfgRows = await qSql<{ value_json: unknown }>(
      t.sql,
      "SELECT value_json FROM plugin_p2p_webrtc.config WHERE key=$1",
      ["network"],
    );
    const rawNet = cfgRows[0]?.value_json;
    const savedNet = (typeof rawNet === "string" ? JSON.parse(rawNet) : rawNet) as
      | Partial<K.ControlNetworkConfig>
      | undefined;
    const initTurn = savedNet?.turnUrl ?? defTurn;
    const initUdpRange = savedNet?.udpPortRange
      ? parseOptionalUdpRange(savedNet.udpPortRange, "saved udpPortRange")
      : defUdpRange;
    let net: K.ControlNetworkConfig = {
      endpoints: savedNet?.endpoints ?? {},
      signalingUrl: savedNet?.signalingUrl ?? defSig,
      ...(initTurn ? { turnUrl: initTurn } : {}),
      ...(initUdpRange ? { udpPortRange: initUdpRange } : {}),
    };

    // C3: serve browser-executable zero-bare-import ESM module at /v1/plugins/p2p-webrtc/ui.js.
    t.route(
      "GET",
      "/ui.js",
      () => ({
        status: 200,
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
        body: UI_CLIENT_JS,
      }),
      { auth: "public" },
    );

    type PeerEntry = {
      peerId: S;
      peerPubKey: S;
      session: W.WebRtcPeerSession;
      bridge: ControlBridgeHandle;
    };
    type PendingOffer = { offerId: S; from: S; session: W.WebRtcPeerSession; createdAt: number };
    const active = new Map<S, PeerEntry>();
    // H2: isolate unverified offers from live `active` peers so forged offers cannot disconnect live runners.
    const pendingOffers = new Map<S, PendingOffer>();
    const pendingBySignalFrom = new Map<S, S>();
    let sigWs: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectAttempt = 0;
    let [sigReady, sigWanted, unloaded] = [false, false, false];
    const stopPing = () => {
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
    };
    const sendSig = (m: Record<S, unknown>) =>
      sigWs?.readyState === WebSocket.OPEN && sigWs.send(JSON.stringify(m));
    const seal = (v: unknown) => K.sealSignalBox(identity.publicKey, v);
    const closePeer = async (dbPeerId: S, cleanup = false) => {
      const e = active.get(dbPeerId);
      if (!e) return;
      active.delete(dbPeerId);
      e.bridge.close();
      await e.session.close(cleanup);
    };
    const dropPending = async (offerId: S, close = true) => {
      const p = pendingOffers.get(offerId);
      if (!p) return;
      pendingOffers.delete(offerId);
      if (pendingBySignalFrom.get(p.from) === offerId) pendingBySignalFrom.delete(p.from);
      if (close) await p.session.close(false).catch(() => {});
    };
    const sweepStaleOffers = () => {
      const cutoff = Date.now() - PENDING_OFFER_TTL_MS;
      for (const [id, p] of [...pendingOffers.entries()]) {
        if (p.createdAt < cutoff) void dropPending(id, true);
      }
    };

    const onOffer = (from: S, payload: S) => {
      let sdp: S;
      try {
        sdp = K.openSignalBox<{ sdp: S }>(identity.publicKey, payload).sdp;
      } catch (err) {
        console.warn(
          `[p2p-webrtc] rejected unreadable offer envelope: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }
      sweepStaleOffers();
      const prevPendingId = pendingBySignalFrom.get(from);
      if (prevPendingId) void dropPending(prevPendingId, true);
      if (pendingOffers.size >= MAX_PENDING_OFFERS) return;

      const offerId = `${from}:${randomBytes(6).toString("hex")}`;
      let verifiedDbPeerId: S | null = null;
      let sentHostCands = 0;
      let sentMirroredHost = false;
      const offerInContainer = opts?.inContainer ?? isContainerEnvironment();
      const mirrorIp = offerInContainer ? resolveHostLanIp() : undefined;
      const session = W.createWebRtcPeerSession({
        role: "answerer",
        peerName: `ctrl-${offerId}`,
        identity,
        peerId: controlId,
        iceServers: bindAddress ? [] : stuns,
        turnUrl: net.turnUrl,
        bindAddress,
        ...(net.udpPortRange ? { udpPortRange: net.udpPortRange } : {}),
        // C2: enforce authenticated peer admission & atomic single-use pair_tokens consumption.
        onVerifyPeer: async (v) => {
          const existing = await qSql<{ peer_id: S; revoked_at: unknown }>(
            t.sql,
            "SELECT peer_id,revoked_at FROM plugin_p2p_webrtc.peers WHERE public_key=$1",
            [v.peerPubKey],
          );
          const row = existing[0];
          if (row) {
            if (row.revoked_at) throw new Error("Peer key has been revoked.");
            await qSql(
              t.sql,
              "UPDATE plugin_p2p_webrtc.peers SET last_transport=$1,last_seen_at=NOW() WHERE public_key=$2",
              ["WebRTC P2P", v.peerPubKey],
            );
            verifiedDbPeerId = String(row.peer_id);
            return;
          }
          // Unknown Ed25519 key MUST prove possession of an unconsumed, unexpired pair token.
          if (!v.pairToken) throw new Error("Pairing token required for unknown peer.");
          const tokenHash = K.sha256Hex(v.pairToken);
          const consumed = await qSql<{ token_id: S; label: S; secret_hash: S }>(
            t.sql,
            "UPDATE plugin_p2p_webrtc.pair_tokens SET consumed_at=NOW() WHERE secret_hash=$1 AND consumed_at IS NULL AND expires_at>NOW() RETURNING token_id,label,secret_hash",
            [tokenHash],
          );
          const tokRow = consumed[0];
          if (!tokRow || !K.timingSafeEqualStr(String(tokRow.secret_hash), tokenHash)) {
            throw new Error("Pairing token invalid, expired, or already used.");
          }
          const dbPeerId = peerIdForPubKey(v.peerPubKey);
          const label = String(tokRow.label || v.peerId);
          await qSql(t.sql, Q_PEER_INSERT, [
            dbPeerId,
            label,
            v.peerPubKey,
            v.fingerprint,
            "WebRTC P2P",
          ]);
          verifiedDbPeerId = dbPeerId;
        },
        signals: {
          onLocalDescription: (aSdp, type) =>
            type === "answer" &&
            sendSig({
              type: "answer",
              roomId,
              from: controlId,
              to: from,
              payload: seal({ sdp: aSdp }),
            }),
          onLocalCandidate: (candidate, mid) => {
            if (/\btyp\s+host\b/i.test(candidate)) {
              if (mirrorIp && !sentMirroredHost) {
                const mirrored = K.mirrorContainerHostCandidate(candidate, mirrorIp, hostUdpPort);
                if (mirrored) {
                  sentMirroredHost = true;
                  sendSig({
                    type: "ice",
                    roomId,
                    from: controlId,
                    to: from,
                    payload: seal({ candidate: mirrored, mid }),
                  });
                }
              }
              if (sentHostCands >= 10) return;
              sentHostCands += 1;
            }
            sendSig({
              type: "ice",
              roomId,
              from: controlId,
              to: from,
              payload: seal({ candidate, mid }),
            });
          },
        },
        onClose: () => {
          void dropPending(offerId, false);
          if (verifiedDbPeerId) {
            const cur = active.get(verifiedDbPeerId);
            if (cur && cur.session === session) {
              active.delete(verifiedDbPeerId);
              cur.bridge.close();
            }
          }
        },
      });
      pendingOffers.set(offerId, { offerId, from, session, createdAt: Date.now() });
      pendingBySignalFrom.set(from, offerId);

      // H2 + C2: promote from pendingOffers -> active and attach bridges ONLY after auth succeeds!
      void session.ready.then(
        async (v) => {
          await dropPending(offerId, false);
          if (unloaded || !verifiedDbPeerId || !session.isChannelOpen("control-rpc")) {
            await session.close(false);
            return;
          }
          const dbPeerId = verifiedDbPeerId;
          if (active.has(dbPeerId)) await closePeer(dbPeerId, false);
          const bridge = attachControlBridges(session, {
            localUrl: t.localUrl,
            natsWsUrl: opts?.natsWsUrl,
            fetchImpl: opts?.fetchImpl,
            onEnrolled: async (machineId) => {
              await qSql(
                t.sql,
                "UPDATE plugin_p2p_webrtc.peers SET machine_id=$1,last_seen_at=NOW() WHERE public_key=$2",
                [machineId, v.peerPubKey],
              );
            },
          });
          active.set(dbPeerId, { peerId: dbPeerId, peerPubKey: v.peerPubKey, session, bridge });
        },
        (err) => {
          console.warn(
            `[p2p-webrtc] incoming peer handshake failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          void dropPending(offerId, false);
        },
      );
      try {
        session.setRemoteDescription(sdp, "offer");
      } catch (err) {
        console.warn(
          `[p2p-webrtc] failed to apply remote offer: ${err instanceof Error ? err.message : String(err)}`,
        );
        void dropPending(offerId, true);
      }
    };

    const connectSig = () => {
      if (unloaded || !sigWanted || sigWs) return;
      // C1: include roomId in Control signaling URL for Cloudflare Worker SignalRoomDO routing.
      const ws = new WebSocket(W.normalizeSignalUrl(net.signalingUrl, roomId));
      sigWs = ws;
      ws.on("open", () => {
        if (!unloaded && sigWs === ws)
          ws.send(
            JSON.stringify({
              type: "register",
              roomId,
              role: "control",
              peerId: controlId,
              controlSecret,
            }),
          );
      });
      ws.on("message", (raw) => {
        if (unloaded || sigWs !== ws) return;
        try {
          const m = JSON.parse(String(raw)) as { type?: S; from?: S; payload?: S; code?: S };
          if (m.type === "registered") {
            sigReady = true;
            reconnectAttempt = 0;
            stopPing();
            pingTimer = setInterval(() => {
              if (!unloaded && sigWs === ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: "ping", roomId }));
              }
            }, 25_000);
            pingTimer.unref();
          } else if (m.type === "pong") {
            // Keepalive acknowledged by signal server.
          } else if (m.type === "offer" && m.from && m.payload) onOffer(m.from, m.payload);
          else if (m.type === "ice" && m.from && m.payload) {
            const offerId = pendingBySignalFrom.get(m.from);
            const p = offerId ? pendingOffers.get(offerId) : undefined;
            if (!p) return;
            const { candidate, mid } = K.openSignalBox<{ candidate: S; mid: S }>(
              identity.publicKey,
              m.payload,
            );
            p.session.addRemoteCandidate(candidate, mid);
          } else if (m.type === "error" && m.code) {
            console.warn(`[p2p-webrtc] signal server error: ${m.code}`);
          }
        } catch (err) {
          console.warn(
            `[p2p-webrtc] failed to handle signal message: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
      ws.on("close", (code, reasonBuf) => {
        stopPing();
        if (sigWs === ws) [sigWs, sigReady] = [null, false];
        const reason = reasonBuf.toString("utf8");
        if (!unloaded && sigWanted && !timer) {
          if (code === 1000 && reason === "Room TTL expired") reconnectAttempt = 0;
          // M4: exponential backoff (1s -> 2s -> 4s ... -> 30s) with ±20% jitter.
          const baseDelay =
            code === 1000 && reason === "Room TTL expired"
              ? 250
              : Math.min(30_000, 1_000 * 2 ** Math.min(reconnectAttempt, 5));
          reconnectAttempt += 1;
          const jitter = baseDelay * (0.8 + Math.random() * 0.4);
          timer = setTimeout(() => {
            timer = null;
            connectSig();
          }, Math.round(jitter));
          timer.unref();
        }
      });
      ws.on("error", () => ws.terminate());
    };
    const ensureSig = () => {
      sigWanted = true;
      connectSig();
    };
    const peerCount = async () => {
      const r = await qSql<{ c: number }>(
        t.sql,
        "SELECT COUNT(*)::int AS c FROM plugin_p2p_webrtc.peers WHERE revoked_at IS NULL",
      );
      return Number(r[0]?.c ?? 0);
    };
    if (opts?.connectSignalingOnStart || (await peerCount()) > 0) ensureSig();

    t.onEvent("machine.status_changed", async (ev) => {
      if (ev.status !== "retired") return;
      const rows = await qSql<{ peer_id: S; public_key: S }>(
        t.sql,
        "UPDATE plugin_p2p_webrtc.peers SET revoked_at=COALESCE(revoked_at,NOW()) WHERE machine_id=$1 RETURNING peer_id,public_key",
        [ev.machineId],
      );
      for (const r of rows) {
        for (const [k, p] of [...active.entries()])
          if (p.peerId === r.peer_id || p.peerPubKey === r.public_key) await closePeer(k, true);
      }
    });

    t.registerActions([
      definePluginAction(
        {
          name: "p2p.create_pair_token",
          summary: "Mint one-time P2P pairing token with saved Control addresses and pinned key.",
          capability: "p2p-webrtc:pair",
          http: { method: "POST", path: "/v1/p2p/pair-tokens" },
          input: z.object({
            label: Z.min(1).max(128),
            ttlSeconds: z.number().int().min(60).max(86400).optional(),
          }),
          output: PairOut,
        },
        async (inp, ctx) => {
          denyWebPairing(ctx.auth.viaWebPairing, "p2p.create_pair_token");
          const ttlSeconds = inp.ttlSeconds ?? 900;
          const j = opts?.mintJoinToken
            ? await opts.mintJoinToken(inp.label, ttlSeconds)
            : await t
                .callAction("machines.token_create", { label: inp.label, ttlSeconds })
                .catch(() =>
                  t.callAction(
                    "machines.token_create",
                    { label: inp.label, ttlSeconds },
                    ctx.grant,
                  ),
                );
          const { directUrls, wgHint } = directAndHint(net.endpoints, t.localUrl);
          const pairToken = K.encodePairToken({
            v: 1,
            controlId,
            controlPubKey: identity.publicKey,
            directUrls,
            ...(wgHint ? { wgHint } : {}),
            signalUrl: net.signalingUrl,
            enrollToken: j.token,
            expiresAt: Math.floor(Date.parse(j.expiresAt) / 1000),
          });
          await qSql(
            t.sql,
            "INSERT INTO plugin_p2p_webrtc.pair_tokens (token_id,label,secret_hash,expires_at,created_by) VALUES ($1,$2,$3,$4,$5)",
            [j.tokenId, inp.label, K.sha256Hex(pairToken), j.expiresAt, ctx.auth.principalId],
          );
          ensureSig();
          const fallbackUrls = resolveInstallUrls({
            installUrl: process.env.THERMITE_INSTALL_URL,
            appTarballUrl: process.env.THERMITE_APP_TARBALL_URL,
          });
          const joinScriptUrl =
            "joinScriptUrl" in j && typeof j.joinScriptUrl === "string" && j.joinScriptUrl
              ? j.joinScriptUrl
              : fallbackUrls.joinScriptUrl;
          const appTarballUrl =
            "appTarballUrl" in j && typeof j.appTarballUrl === "string" && j.appTarballUrl
              ? j.appTarballUrl
              : fallbackUrls.appTarballUrl;
          const tarEnv = appTarballUrl ? `THERMITE_APP_TARBALL_URL=${appTarballUrl} ` : "";
          return {
            tokenId: j.tokenId,
            pairToken,
            label: inp.label,
            controlId,
            controlPubKey: identity.publicKey,
            signalUrl: net.signalingUrl,
            directUrls,
            expiresAt: j.expiresAt,
            joinScriptUrl,
            ...(appTarballUrl ? { appTarballUrl } : {}),
            freshCommand: `curl -fsSL ${joinScriptUrl} | sudo ${tarEnv}sh -s -- --pair ${pairToken}`,
            cliCommand: `thermite join --pair ${pairToken}`,
          };
        },
      ),
      definePluginAction(
        {
          name: "p2p.status",
          summary:
            "Return saved Control addresses, signaling/TURN settings, and detected local endpoints.",
          capability: "p2p-webrtc:read",
          idempotent: true,
          mcp: { readOnly: true },
          http: { method: "GET", path: "/v1/p2p/status" },
          input: z.object({}),
          output: StatusOut,
        },
        async () => {
          const inContainer = opts?.inContainer ?? isContainerEnvironment();
          return {
            controlId,
            controlPubKey: identity.publicKey,
            fingerprint: identity.fingerprint,
            roomId,
            endpoints: net.endpoints,
            signalingUrl: net.signalingUrl,
            ...(net.turnUrl ? { turnUrl: net.turnUrl } : {}),
            ...(net.udpPortRange ? { udpPortRange: net.udpPortRange } : {}),
            inContainer,
            signalingConnected: sigReady && sigWs?.readyState === WebSocket.OPEN,
            activePeers: active.size,
            pairedPeers: await peerCount(),
            detectedEndpoints: await detectLocalEndpoints(t.localUrl, {
              disableOverlayProbe: opts?.disableOverlayProbe,
              inContainer,
            }),
          };
        },
      ),
      definePluginAction(
        {
          name: "p2p.list_peers",
          summary:
            "List verified P2P runner peers and fingerprints (never returns raw pairing tokens).",
          capability: "p2p-webrtc:read",
          idempotent: true,
          mcp: { readOnly: true },
          http: { method: "GET", path: "/v1/p2p/peers" },
          input: z.object({ includeRevoked: z.boolean().optional() }),
          output: z.object({ peers: z.array(PeerOut) }),
        },
        async (inp) => {
          const wh = inp.includeRevoked ? "" : "WHERE revoked_at IS NULL";
          const rows = await qSql<Record<S, unknown>>(
            t.sql,
            `SELECT peer_id,machine_id,label,public_key,fingerprint,last_transport,last_seen_at,revoked_at,created_at FROM plugin_p2p_webrtc.peers ${wh} ORDER BY created_at DESC`,
          );
          const live = new Set([...active.values()].map((p) => p.peerPubKey));
          return {
            peers: rows.map((r) => ({
              peerId: String(r.peer_id),
              ...(r.machine_id ? { machineId: String(r.machine_id) } : {}),
              label: String(r.label),
              fingerprint: String(r.fingerprint),
              ...(r.last_transport ? { lastTransport: String(r.last_transport) } : {}),
              ...(r.last_seen_at
                ? { lastSeenAt: new Date(String(r.last_seen_at)).toISOString() }
                : {}),
              ...(r.revoked_at ? { revokedAt: new Date(String(r.revoked_at)).toISOString() } : {}),
              connected: live.has(String(r.public_key)) || active.has(String(r.peer_id)),
              createdAt: new Date(String(r.created_at)).toISOString(),
            })),
          };
        },
      ),
      definePluginAction(
        {
          name: "p2p.revoke_peer",
          summary: "Revoke a paired P2P runner peer key and disconnect its session.",
          capability: "p2p-webrtc:manage",
          idempotent: true,
          mcp: { destructive: true },
          http: { method: "DELETE", path: "/v1/p2p/peers/:peerId" },
          input: z.object({ peerId: Z.min(1).max(128) }),
          output: z.object({ peerId: Z, revoked: z.literal(true) }),
        },
        async (inp, ctx) => {
          denyWebPairing(ctx.auth.viaWebPairing, "p2p.revoke_peer");
          const rows = await qSql<{ peer_id: S; public_key: S }>(
            t.sql,
            "UPDATE plugin_p2p_webrtc.peers SET revoked_at=COALESCE(revoked_at,NOW()) WHERE peer_id=$1 RETURNING peer_id,public_key",
            [inp.peerId],
          );
          if (!rows.length) throw new ThermiteError("NOT_FOUND", `Peer "${inp.peerId}" not found.`);
          const pub = rows[0]?.public_key;
          for (const [k, p] of [...active.entries()])
            if (p.peerId === inp.peerId || (pub && p.peerPubKey === pub)) await closePeer(k, true);
          return { peerId: inp.peerId, revoked: true as const };
        },
      ),
      definePluginAction(
        {
          name: "p2p.configure_network",
          summary:
            "Save Control reachable addresses, signaling endpoint, and optional user-owned TURN URL.",
          capability: "p2p-webrtc:manage",
          idempotent: true,
          http: { method: "PATCH", path: "/v1/p2p/network" },
          input: NetIn,
          output: NetOut,
        },
        async (inp, ctx) => {
          denyWebPairing(ctx.auth.viaWebPairing, "p2p.configure_network");
          const endpoints = mergeEndpoints(net.endpoints, inp.endpoints);
          const signalingUrl =
            inp.signalingUrl !== undefined
              ? assertUrl(inp.signalingUrl, WS_SCH, "signaling")
              : net.signalingUrl;
          const turnUrl =
            inp.turnUrl === null || inp.turnUrl === ""
              ? undefined
              : inp.turnUrl !== undefined
                ? assertUrl(inp.turnUrl, TURN_SCH, "TURN")
                : net.turnUrl;
          const udpPortRange =
            inp.udpPortRange === null || inp.udpPortRange === ""
              ? undefined
              : inp.udpPortRange !== undefined
                ? assertUdpRange(inp.udpPortRange)
                : net.udpPortRange;
          const changed = signalingUrl !== net.signalingUrl;
          net = {
            endpoints,
            signalingUrl,
            ...(turnUrl ? { turnUrl } : {}),
            ...(udpPortRange ? { udpPortRange } : {}),
          };
          await qSql(t.sql, Q_CFG_UPSERT, ["network", JSON.stringify(net)]);
          if (changed && sigWs) {
            stopPing();
            sigWs.removeAllListeners();
            sigWs.terminate();
            [sigWs, sigReady, reconnectAttempt] = [null, false, 0];
            if (!unloaded && sigWanted) connectSig();
          }
          return {
            endpoints,
            signalingUrl,
            ...(turnUrl ? { turnUrl } : {}),
            ...(udpPortRange ? { udpPortRange } : {}),
          };
        },
      ),
    ]);

    t.provide({ controlId, controlPubKey: identity.publicKey, roomId, ensureSignaling: ensureSig });
    return async () => {
      [unloaded, sigWanted] = [true, false];
      stopPing();
      if (timer) clearTimeout(timer);
      timer = null;
      if (sigWs) {
        sigWs.removeAllListeners();
        sigWs.terminate();
        [sigWs, sigReady] = [null, false];
      }
      for (const id of [...pendingOffers.keys()]) await dropPending(id, true);
      for (const id of [...active.keys()]) await closePeer(id, false);
      W.cleanupIfIdle();
    };
  };
  return { manifest: P2P_WEBRTC_MANIFEST, setup };
}
