import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocket } from "ws";
import * as K from "./crypto.ts";
import * as W from "./webrtc-session.ts";

type S = string;
type R<T> = Readonly<T>;
export type DataChannelWsSocketFactory = (
  u: S,
  opts: unknown,
) => Promise<{ socket: globalThis.WebSocket }>;
type AT1 = {
  transportLabel: S;
  wsFactory?: DataChannelWsSocketFactory;
  natsUrlOverride?: S;
};
type AT2 = { loopbackControlUrl?: S; forceControlGitProxy?: boolean; close(): Promise<void> };
export type ActiveRunnerTransport = R<AT1 & AT2>;
type TF1 = R<{
  controlUrl: S;
  machineId?: S;
  config?: Record<S, unknown>;
  signal?: AbortSignal;
}>;
export type RunnerTransportFactory = (opts: TF1) => Promise<ActiveRunnerTransport>;

const PLUGIN_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
async function loadSiblingPluginModule(
  slug: S,
  env: R<Record<S, S | undefined>> = process.env,
): Promise<Record<S, unknown> | undefined> {
  if (!PLUGIN_SLUG_RE.test(slug)) throw new Error(`Invalid runner plugin "${slug}".`);
  const files = ["src/runner-adapter.ts", "dist/runner-adapter.js"];
  const explicitDir = env.THERMITE_PLUGINS_DIR?.trim();
  if (explicitDir) {
    const p = files.map((x) => join(explicitDir, slug, x)).find(existsSync);
    return p ? ((await import(pathToFileURL(p).href)) as Record<S, unknown>) : undefined;
  }
  const pluginsRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const p = files.map((x) => join(pluginsRoot, slug, x)).find(existsSync);
  try {
    return (await import(p ? pathToFileURL(p).href : `@thermite/plugin-${slug}/runner`)) as Record<
      S,
      unknown
    >;
  } catch (err) {
    if (p) throw err;
    return undefined;
  }
}
const MAX_PENDING_HTTP = 32;
const MAX_RESP_BYTES = 128 * 1024 * 1024;
const DIRECT_SCH = new Set(["http:", "https:", "ws:", "wss:"]);

class SignalHandshakeError extends Error {
  constructor(message: S) {
    super(message);
    this.name = "SignalHandshakeError";
  }
}

export type JoinViaMode = "auto" | "direct" | "tailscale" | "wireguard" | "webrtc";
export type LoopbackHttpProxy = R<{
  url: S;
  setSession(next: W.WebRtcPeerSession): void;
  close(): Promise<void>;
}>;
type CS1 = {
  signalUrl: S;
  controlPubKey: S;
  identity: K.Ed25519Identity;
  peerId?: S;
  pairToken?: S;
};
type CS2 = { turnUrl?: S; iceServers?: readonly S[]; bindAddress?: S; iceTimeoutMs?: number };
export type ConnectSignalOptions = R<CS1 & CS2>;
export type NegotiatedTransport =
  | R<{ kind: "direct" | "tailscale" | "wireguard"; transportLabel: S; controlUrl: S }>
  | R<{ kind: "webrtc"; transportLabel: "WebRTC P2P"; session: W.WebRtcPeerSession }>;
type WF1 = { payload: K.PairTokenPayloadV1; via: JoinViaMode; signalUrl?: S; turnUrl?: S };
type WF2 = { directTimeoutMs?: number; overlayTimeoutMs?: number; iceTimeoutMs?: number };
type WF3 = {
  probeHttp?: (url: S, timeoutMs: number) => Promise<boolean>;
  connectWebRtc?: () => Promise<W.WebRtcPeerSession>;
  prepareTailscale?: () => Promise<void>;
};
export type WaterfallOptions = R<WF1 & WF2 & WF3>;
type PR1 = { pair: S; via: JoinViaMode; signalUrl?: S; turn?: S; tailscaleAuthKeyFile?: S };
type PR2 = { name?: S; configDir: S; wallMode?: "container" | "host"; skipService: boolean };
type PR3 = {
  tailscaleBringUp?: (authKeyFile: S) => Promise<unknown>;
  loadPluginModule?: (
    slug: S,
    env?: R<Record<S, S | undefined>>,
  ) => Promise<Record<S, unknown> | undefined>;
};
export type PairRunnerInput = R<
  PR1 &
    PR2 &
    PR3 & {
      ctx: {
        io: {
          fetch: typeof fetch;
          joinMachine: (opts: Record<S, unknown>) => Promise<Record<S, unknown>>;
          env: R<Record<S, S | undefined>>;
          stderr?: (s: S) => void;
        };
      };
    }
>;

const hasCtl = (v: S): boolean => {
  for (let i = 0; i < v.length; i += 1) {
    const code = v.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

export function formatMissingTailscalePluginDiagnostic(authKeyFile: S): S {
  const trimmed = authKeyFile.trim();
  const safePath =
    trimmed && !hasCtl(trimmed) && !/\s/.test(trimmed) && !trimmed.startsWith("-")
      ? trimmed
      : "<0600-path>";
  return [
    'Tailscale auth-key bring-up requires the "net-wireguard" plugin (not installed).',
    `Install "net-wireguard" or run "tailscale up --auth-key=file:${safePath}" manually.`,
  ].join(" ");
}

export function formatSymmetricNatDiagnostic(cause?: S): S {
  const d = cause ? ` (${cause})` : "";
  return [
    `Direct UDP blocked or symmetric NAT${d} — Thermite never relays your code or traffic through our servers.`,
    "Choose a private fallback under your control:",
    "  (a) Tailscale:       thermite join --via tailscale --pair <pair-token>",
    "  (b) WireGuard:       thermite join --via wireguard --pair <pair-token>",
    "  (c) User-owned TURN: thermite join --pair <pair-token> --turn turns:turn.your-domain.example:5349",
    "      or Direct WSS:   thermite join https://control.example --token <join-token>",
  ].join("\n");
}
const toHealthUrl = (raw: S): S | null => {
  const trimmed = raw.trim();
  if (!K.isValidSchemeUrl(trimmed, DIRECT_SCH)) return null;
  const u = new URL(trimmed);
  if (u.protocol === "http:" || u.protocol === "https:")
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  const p = u.pathname.replace(/\/nats\/?$/, "").replace(/\/+$/, "");
  return `${u.protocol === "wss:" ? "https:" : "http:"}//${u.host}${p}`;
};
const overlayUrl = (hint: K.WgHint | undefined, want: "tailscale" | "wireguard"): S | null => {
  const raw = want === "tailscale" ? hint?.tailscaleDns?.trim() : hint?.allowedIp?.trim();
  if (!raw || K.UNSAFE_URL_CHARS_RE.test(raw)) return null;
  if (/^https?:\/\//i.test(raw)) return raw.replace(/\/+$/, "");
  const host = want === "wireguard" ? raw.replace(/\/\d+$/, "") : raw;
  return host ? `http://${host}:8800` : null;
};
async function probeHealthInfo(
  baseUrl: S,
  timeoutMs: number,
  fetchFn = fetch,
): Promise<{ ok: boolean; natsUrl?: S }> {
  try {
    const r = await fetchFn(`${baseUrl.replace(/\/+$/, "")}/v1/health`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return { ok: false };
    const b = (await r.json()) as { ok?: boolean; natsUrl?: S };
    return { ok: b.ok === true, ...(typeof b.natsUrl === "string" ? { natsUrl: b.natsUrl } : {}) };
  } catch {
    return { ok: false };
  }
}
const defaultProbeHttp = async (baseUrl: S, timeoutMs: number, fetchFn = fetch) =>
  (await probeHealthInfo(baseUrl, timeoutMs, fetchFn)).ok;

export async function negotiateTransportWaterfall(
  opts: WaterfallOptions,
): Promise<NegotiatedTransport> {
  const probe = opts.probeHttp ?? ((u, ms) => defaultProbeHttp(u, ms));
  const [dMs, oMs] = [opts.directTimeoutMs ?? 1_500, opts.overlayTimeoutMs ?? 1_500];
  if (opts.via === "auto" || opts.via === "direct") {
    const seen = new Set<S>();
    for (const raw of opts.payload.directUrls) {
      const base = toHealthUrl(raw);
      if (!base || seen.has(base)) continue;
      seen.add(base);
      if (await probe(base, dMs))
        return { kind: "direct", transportLabel: "Direct NATS", controlUrl: base };
    }
    if (opts.via === "direct")
      throw new Error("Control unreachable over Direct NATS URLs (--via direct).");
  }
  if (opts.via === "auto" || opts.via === "tailscale" || opts.via === "wireguard") {
    const ord: readonly ("tailscale" | "wireguard")[] =
      opts.via === "wireguard"
        ? ["wireguard"]
        : opts.via === "tailscale"
          ? ["tailscale"]
          : opts.payload.wgHint?.kind === "wireguard"
            ? ["wireguard", "tailscale"]
            : ["tailscale", "wireguard"];
    for (const k of ord) {
      if (k === "tailscale" && opts.prepareTailscale) await opts.prepareTailscale();
      const base = overlayUrl(opts.payload.wgHint, k);
      if (base && (await probe(base, oMs))) {
        const transportLabel = k === "tailscale" ? "Tailscale" : "WireGuard";
        return { kind: k, transportLabel, controlUrl: base };
      }
    }
    if (opts.via === "tailscale" || opts.via === "wireguard") {
      const cmd = opts.via === "tailscale" ? "tailscale status" : "wg-quick up thermite0";
      throw new Error(`Control unreachable over ${opts.via}. Verify "${cmd}" or use --via auto.`);
    }
  }
  if (!opts.connectWebRtc) throw new Error(formatSymmetricNatDiagnostic("no WebRTC connector"));
  try {
    return { kind: "webrtc", transportLabel: "WebRTC P2P", session: await opts.connectWebRtc() };
  } catch (e) {
    if (e instanceof SignalHandshakeError) throw e;
    throw new Error(formatSymmetricNatDiagnostic(e instanceof Error ? e.message : String(e)));
  }
}

export async function connectWebRtcOverSignal(
  opts: ConnectSignalOptions,
): Promise<W.WebRtcPeerSession> {
  const roomId = K.deriveRoomId(opts.controlPubKey);
  const peerId = opts.peerId ?? `p_${randomBytes(8).toString("hex")}`;
  // C1: include roomId in signaling URL path/query so CF Worker SignalRoomDO routes cleanly.
  const wsUrl = W.normalizeSignalUrl(opts.signalUrl, roomId);
  const timeoutMs = opts.iceTimeoutMs ?? 15_000;
  let sigClosed = false;
  const ws = await new Promise<WebSocket>((ok, rej) => {
    const s = new WebSocket(wsUrl);
    const t = setTimeout(
      () => {
        s.terminate();
        rej(new SignalHandshakeError(`Signaling timeout (${wsUrl}).`));
      },
      Math.min(timeoutMs, 5_000),
    );
    t.unref();
    s.once("open", () => {
      clearTimeout(t);
      ok(s);
    });
    s.once("error", (e) => {
      clearTimeout(t);
      rej(
        new SignalHandshakeError(
          `Signaling connection failed (${wsUrl}): ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
    });
  });
  const sendSig = (m: Record<S, unknown>) => {
    if (!sigClosed && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  };
  const closeSignal = async (reason = "connected") => {
    if (sigClosed) return;
    sigClosed = true;
    if (ws.readyState !== WebSocket.OPEN) return void ws.terminate();
    ws.send(JSON.stringify({ type: "close", roomId, from: peerId, to: "control", reason }));
    ws.close(1000, reason);
    await new Promise<void>((done) => {
      const t = setTimeout(() => {
        ws.terminate();
        done();
      }, 300);
      t.unref();
      ws.once("close", () => {
        clearTimeout(t);
        done();
      });
    });
  };
  let session: W.WebRtcPeerSession | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const clearRetry = () => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  };
  let answerReceived = false;
  let [localIce, localSrflx, remoteIce, remoteSrflx, localHostSent] = [0, 0, 0, 0, 0];
  let lastOfferSdp: S | null = null;
  const bufferedLocalIce: Array<{ candidate: S; mid: S }> = [];
  let offlineRetries = 0;

  try {
    await new Promise<void>((ok, rej) => {
      const t = setTimeout(
        () => rej(new SignalHandshakeError("Signaling register timed out.")),
        3_000,
      );
      t.unref();
      const onM = (raw: WebSocket.RawData) => {
        const m = JSON.parse(String(raw)) as { type?: S; code?: S };
        if (m.type !== "registered" && m.type !== "error") return;
        clearTimeout(t);
        ws.off("message", onM);
        if (m.type === "registered") ok();
        else rej(new SignalHandshakeError(`Signaling error: ${m.code ?? "unknown"}`));
      };
      ws.on("message", onM);
      ws.once("close", () => {
        clearTimeout(t);
        rej(new SignalHandshakeError("Signaling closed before registration."));
      });
      sendSig({ type: "register", roomId, role: "peer", peerId });
    });
    const seal = (v: unknown) => K.sealSignalBox(opts.controlPubKey, v);
    ws.on("message", (raw) => {
      if (sigClosed || !session) return;
      try {
        const m = JSON.parse(String(raw)) as { type?: S; payload?: S; code?: S };
        if (m.type === "answer" && m.payload) {
          clearRetry();
          answerReceived = true;
          const { sdp } = K.openSignalBox<{ sdp: S }>(opts.controlPubKey, m.payload);
          session.setRemoteDescription(sdp, "answer");
        } else if (m.type === "ice" && m.payload) {
          const { candidate, mid } = K.openSignalBox<{ candidate: S; mid: S }>(
            opts.controlPubKey,
            m.payload,
          );
          remoteIce += 1;
          if (/\btyp\s+srflx\b/i.test(candidate)) remoteSrflx += 1;
          session.addRemoteCandidate(candidate, mid);
        } else if (m.type === "error" && m.code === "control_offline") {
          if (offlineRetries === 0 && lastOfferSdp && !retryTimer) {
            offlineRetries = 1;
            retryTimer = setTimeout(() => {
              retryTimer = null;
              if (sigClosed || answerReceived || !lastOfferSdp) return;
              sendSig({
                type: "offer",
                roomId,
                from: peerId,
                to: "control",
                payload: seal({ sdp: lastOfferSdp }),
              });
              for (const c of bufferedLocalIce) {
                sendSig({
                  type: "ice",
                  roomId,
                  from: peerId,
                  to: "control",
                  payload: seal(c),
                });
              }
            }, 2_000);
            retryTimer.unref();
          } else if (offlineRetries > 0 && !retryTimer) {
            session.abort(
              new SignalHandshakeError(
                "Control is not connected to the signal server (control_offline). Verify Control is running and connected in Setup › P2P Runners.",
              ),
            );
          }
        } else if (m.type === "error" && m.code) {
          session.abort(new SignalHandshakeError(`Signal server rejected handshake (${m.code}).`));
        }
      } catch {}
    });
    ws.on("close", (code, reasonBuf) => {
      if (sigClosed || answerReceived || !session) return;
      const reason = reasonBuf.toString("utf8");
      session.abort(
        new SignalHandshakeError(
          `Signal server closed before Control answered (${code}${reason ? `: ${reason}` : ""}).`,
        ),
      );
    });
    session = W.createWebRtcPeerSession({
      role: "offerer",
      peerName: `runner-${peerId}`,
      identity: opts.identity,
      peerId,
      ...(opts.pairToken ? { pairToken: opts.pairToken } : {}),
      expectedControlPubKey: opts.controlPubKey,
      iceServers: opts.iceServers,
      turnUrl: opts.turnUrl,
      bindAddress: opts.bindAddress,
      iceTimeoutMs: timeoutMs,
      signals: {
        onLocalDescription: (sdp, type) => {
          if (type !== "offer") return;
          lastOfferSdp = sdp;
          sendSig({ type: "offer", roomId, from: peerId, to: "control", payload: seal({ sdp }) });
        },
        onLocalCandidate: (candidate, mid) => {
          if (/\btyp\s+host\b/i.test(candidate)) {
            if (localHostSent >= 10) return;
            localHostSent += 1;
          }
          localIce += 1;
          if (/\btyp\s+srflx\b/i.test(candidate)) localSrflx += 1;
          bufferedLocalIce.push({ candidate, mid });
          if (!retryTimer) {
            sendSig({
              type: "ice",
              roomId,
              from: peerId,
              to: "control",
              payload: seal({ candidate, mid }),
            });
          }
        },
      },
    });
    await session.ready;
    clearRetry();
    await closeSignal("connected");
    return session;
  } catch (e) {
    clearRetry();
    await closeSignal("failed");
    await session?.close(true);
    if (e instanceof SignalHandshakeError) throw e;
    const base = e instanceof Error ? e.message : String(e);
    const stats = `answer=${answerReceived ? "yes" : "no"}, localIce=${localIce}[${localSrflx} srflx], remoteIce=${remoteIce}[${remoteSrflx} srflx]`;
    throw new Error(`${base} [${stats}]`);
  }
}

// 9-member W3C WebSocket shim over `nats` DC with pre-attach `onmessage` buffer AND H3 fresh-PC reconnect.
export function createDataChannelWsFactory(
  initialSession: W.WebRtcPeerSession,
  reconnect?: () => Promise<W.WebRtcPeerSession>,
): DataChannelWsSocketFactory {
  type SockBinding = {
    session: W.WebRtcPeerSession;
    inbound: ArrayBuffer[];
    onOpen: ((e: unknown) => void) | null;
    onMsg: ((e: { data: ArrayBuffer }) => void) | null;
    onErr: ((e: unknown) => void) | null;
    onClose: ((e: { wasClean: boolean; code: number; reason: S }) => void) | null;
    binaryType: S;
    closed: boolean;
  };
  const bindSession = (session: W.WebRtcPeerSession): SockBinding => {
    const b: SockBinding = {
      session,
      inbound: [],
      onOpen: null,
      onMsg: null,
      onErr: null,
      onClose: null,
      binaryType: "arraybuffer",
      closed: false,
    };
    session.onMessage("nats", (buf) => {
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
      if (b.onMsg) b.onMsg({ data: ab });
      else b.inbound.push(ab);
    });
    session.onChannelClose("nats", () => {
      if (b.closed) return;
      b.closed = true;
      b.onClose?.({ wasClean: false, code: 1006, reason: "DataChannel closed" });
    });
    return b;
  };

  let cur = bindSession(initialSession);
  let usedInitial = false;

  const makeSocket = (b: SockBinding): globalThis.WebSocket => {
    const sock: Record<S, unknown> = {
      url: "wss://p2p.thermite.local/nats",
      send(data: ArrayBuffer | ArrayBufferView | S) {
        if (b.closed) throw new Error("NATS DataChannel socket closed.");
        const bytes =
          typeof data === "string"
            ? Buffer.from(data, "utf8")
            : ArrayBuffer.isView(data)
              ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              : new Uint8Array(data);
        b.session.send("nats", bytes);
      },
      close() {
        if (b.closed) return;
        b.closed = true;
        b.onClose?.({ wasClean: true, code: 1000, reason: "closed" });
      },
    };
    Object.defineProperties(sock, {
      binaryType: {
        get: () => b.binaryType,
        set: (v: S) => {
          b.binaryType = v;
        },
      },
      bufferedAmount: { get: () => b.session.bufferedAmount("nats") },
      onerror: {
        get: () => b.onErr,
        set: (fn: SockBinding["onErr"]) => {
          b.onErr = fn;
        },
      },
      onclose: {
        get: () => b.onClose,
        set: (fn: SockBinding["onClose"]) => {
          b.onClose = fn;
        },
      },
      onopen: {
        get: () => b.onOpen,
        set: (fn: SockBinding["onOpen"]) => {
          b.onOpen = fn;
          if (fn && !b.closed && b.session.isChannelOpen("nats")) queueMicrotask(() => fn({}));
        },
      },
      onmessage: {
        get: () => b.onMsg,
        set: (fn: SockBinding["onMsg"]) => {
          b.onMsg = fn;
          if (!fn || !b.inbound.length) return;
          const q = b.inbound.splice(0);
          queueMicrotask(() => {
            for (const data of q) b.onMsg?.({ data });
          });
        },
      },
    });
    return sock as unknown as globalThis.WebSocket;
  };

  return async () => {
    if (!usedInitial && !cur.closed && cur.session.isChannelOpen("nats")) {
      usedInitial = true;
      return { socket: makeSocket(cur) };
    }
    if (!reconnect) {
      throw new Error("WebRTC DataChannel closed and no reconnect factory configured.");
    }
    await cur.session.close(false).catch(() => {});
    const fresh = await reconnect();
    cur = bindSession(fresh);
    return { socket: makeSocket(cur) };
  };
}

export async function startLoopbackHttpProxy(
  initialSession: W.WebRtcPeerSession,
  opts?: R<{ enableControlRpc?: boolean }>,
): Promise<LoopbackHttpProxy> {
  const enableRpc = opts?.enableControlRpc ?? false;
  const pending = new Map<number, { res: ServerResponse; ch: W.P2pChannelName; rxBytes: number }>();
  let session = initialSession;
  let nextId = 1;

  const abortChannel = (ch?: W.P2pChannelName) => {
    for (const [id, entry] of [...pending.entries()]) {
      if (ch && entry.ch !== ch) continue;
      pending.delete(id);
      if (!entry.res.writableEnded) entry.res.destroy(new Error("P2P DataChannel closed."));
    }
  };

  const attachSession = (s: W.WebRtcPeerSession) => {
    session = s;
    const wireChannel = (ch: W.P2pChannelName) => {
      // H6: stream-buffered frame parser handles RES_HEAD > 16 KiB cleanly.
      const parser = W.createHttpFrameParser(
        (f) => {
          const entry = pending.get(f.streamId);
          if (!entry || entry.ch !== ch) return;
          if (f.kind === W.HTTP_FRAME.RES_HEAD) {
            try {
              const m = JSON.parse(f.payload.toString("utf8")) as {
                status: number;
                headers?: Record<S, S>;
              };
              entry.res.writeHead(m.status, m.headers);
            } catch {
              pending.delete(f.streamId);
              entry.res.destroy();
            }
          } else if (f.kind === W.HTTP_FRAME.RES_BODY && !entry.res.writableEnded) {
            entry.rxBytes += f.payload.byteLength;
            if (entry.rxBytes > MAX_RESP_BYTES) {
              pending.delete(f.streamId);
              entry.res.destroy(new Error("P2P HTTP response exceeded size cap."));
              return;
            }
            entry.res.write(f.payload);
          } else if (f.kind === W.HTTP_FRAME.RES_END) {
            pending.delete(f.streamId);
            if (!entry.res.writableEnded) entry.res.end();
          } else if (f.kind === W.HTTP_FRAME.RST) {
            pending.delete(f.streamId);
            entry.res.destroy();
          }
        },
        () => abortChannel(ch),
      );
      s.onMessage(ch, (raw) => parser.push(raw));
      // H3: abort in-flight HTTP/Git requests immediately if DataChannel drops.
      s.onChannelClose(ch, () => {
        parser.reset();
        abortChannel(ch);
      });
    };
    wireChannel("git-http");
    if (enableRpc) wireChannel("control-rpc");
  };
  attachSession(initialSession);

  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const p = req.url ?? "/";
    const ch: W.P2pChannelName | null = p.startsWith("/git/")
      ? "git-http"
      : enableRpc && p.startsWith("/v1/")
        ? "control-rpc"
        : null;
    if (!ch) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end('{"error":{"code":"FORBIDDEN","message":"Path not bridged over P2P."}}');
      return;
    }
    if (pending.size >= MAX_PENDING_HTTP) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end('{"error":{"code":"OVERLOADED","message":"Too many concurrent P2P HTTP requests."}}');
      return;
    }
    const id = nextId++;
    const activeSession = session;
    pending.set(id, { res, ch, rxBytes: 0 });
    // H5: clean up pending entry and send RST if local HTTP client disconnects early.
    const onAborted = () => {
      if (!pending.delete(id)) return;
      if (activeSession.isChannelOpen(ch)) {
        void activeSession.sendPaced(ch, W.encodeHttpFrame(id, W.HTTP_FRAME.RST)).catch(() => {});
      }
    };
    res.on("close", () => {
      if (!res.writableEnded) onAborted();
    });
    req.on("aborted", onAborted);

    const headers: Record<S, S> = {};
    for (const [k, v] of Object.entries(req.headers))
      headers[k] = Array.isArray(v) ? v.join(", ") : (v ?? "");
    void (async () => {
      try {
        const hd = Buffer.from(JSON.stringify({ method: req.method ?? "GET", path: p, headers }));
        await activeSession.sendPaced(ch, W.encodeHttpFrame(id, W.HTTP_FRAME.REQ_HEAD, hd));
        for await (const c of req) {
          if (!pending.has(id)) return;
          const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
          for (let i = 0; i < b.byteLength; i += W.HTTP_BODY_CHUNK) {
            const slice = b.subarray(i, i + W.HTTP_BODY_CHUNK);
            await activeSession.sendPaced(ch, W.encodeHttpFrame(id, W.HTTP_FRAME.REQ_BODY, slice));
          }
        }
        if (pending.has(id)) {
          await activeSession.sendPaced(ch, W.encodeHttpFrame(id, W.HTTP_FRAME.REQ_END));
        }
      } catch {
        pending.delete(id);
        if (!res.headersSent) res.writeHead(502);
        if (!res.writableEnded) res.end();
      }
    })();
  });
  await new Promise<void>((ok, rej) => srv.once("error", rej).listen(0, "127.0.0.1", ok));
  return {
    url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
    setSession(next) {
      abortChannel();
      attachSession(next);
    },
    async close() {
      abortChannel();
      srv.closeAllConnections?.();
      await new Promise<void>((d) => srv.close(() => d()));
    },
  };
}

async function peerIdentity(path: S): Promise<K.Ed25519Identity> {
  try {
    const r = JSON.parse(await readFile(path, "utf8")) as K.Ed25519Identity;
    if (r.publicKey && r.privateKeyB64 && r.fingerprint) return r;
  } catch {}
  const id = K.generateEd25519Identity();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(id, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  return id;
}

export const createRunnerTransport: RunnerTransportFactory = async (opts) => {
  const c = (opts.config ?? {}) as Record<S, unknown>;
  const str = (k: S) => (typeof c[k] === "string" ? (c[k] as S) : undefined);
  const [controlPubKey, signalUrl] = [str("controlPubKey") ?? "", str("signalUrl") ?? ""];
  const directUrls = Array.isArray(c.directUrls)
    ? c.directUrls.filter((x): x is S => typeof x === "string")
    : [];
  const wgHint = c.wgHint && typeof c.wgHint === "object" ? (c.wgHint as K.WgHint) : undefined;
  const [turnUrl, bindAddress, pPath, pairToken] = [
    str("turnUrl"),
    str("bindAddress"),
    str("peerKeyPath"),
    str("pairToken"),
  ];
  const iceTimeoutMs = typeof c.iceTimeoutMs === "number" ? c.iceTimeoutMs : 15_000;
  const identity = pPath ? await peerIdentity(pPath) : K.generateEd25519Identity();
  const payload: K.PairTokenPayloadV1 = {
    v: 1,
    controlId: str("controlId") ?? "control",
    controlPubKey,
    directUrls,
    ...(wgHint ? { wgHint } : {}),
    signalUrl,
    enrollToken: "runtime",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  };
  const dialWebRtc = () =>
    connectWebRtcOverSignal({
      signalUrl,
      controlPubKey,
      identity,
      peerId: opts.machineId ?? `r_${randomBytes(6).toString("hex")}`,
      ...(pairToken ? { pairToken } : {}),
      turnUrl,
      bindAddress,
      iceTimeoutMs,
    });
  const chosen = await negotiateTransportWaterfall({
    payload,
    via: (str("mode") ?? "auto") as JoinViaMode,
    signalUrl,
    turnUrl,
    iceTimeoutMs,
    connectWebRtc: dialWebRtc,
  });
  // H3: preserve chosen.controlUrl (and discovered natsUrl) so daemon never dials stale 127.0.0.1:<oldPort>.
  if (chosen.kind !== "webrtc") {
    const info = await probeHealthInfo(chosen.controlUrl, 1_500);
    return {
      transportLabel: chosen.transportLabel,
      loopbackControlUrl: chosen.controlUrl,
      forceControlGitProxy: true,
      ...(info.natsUrl ? { natsUrlOverride: info.natsUrl } : {}),
      close: async () => {},
    } satisfies ActiveRunnerTransport;
  }
  let liveSession = chosen.session;
  const proxy = await startLoopbackHttpProxy(liveSession, { enableControlRpc: false });
  // H3: fresh-PeerConnection reconnect wired into wsFactory and loopback proxy.
  const wsFactory = createDataChannelWsFactory(liveSession, async () => {
    const fresh = await dialWebRtc();
    liveSession = fresh;
    proxy.setSession(fresh);
    return fresh;
  });
  return {
    transportLabel: "WebRTC P2P",
    wsFactory,
    loopbackControlUrl: proxy.url,
    forceControlGitProxy: true,
    async close() {
      await proxy.close();
      await liveSession.close(true);
    },
  } satisfies ActiveRunnerTransport;
};
export const runnerTransportFactory: RunnerTransportFactory = createRunnerTransport;

export async function autoNegotiateAndJoin(opts: PairRunnerInput): Promise<R<{ data: unknown }>> {
  const payload = K.decodePairToken(opts.pair);
  const signalUrl = opts.signalUrl ?? payload.signalUrl;
  const peerKeyPath = join(opts.configDir, "p2p-key.json");
  const identity = await peerIdentity(peerKeyPath);
  const bindAddress = opts.ctx.io.env.THERMITE_P2P_BIND_ADDRESS?.trim() || undefined;
  const rawTsAuthKeyFile = opts.tailscaleAuthKeyFile;
  const hasTsAuthKeyFile = Boolean(rawTsAuthKeyFile && rawTsAuthKeyFile.trim().length > 0);
  const writeErr = opts.ctx.io.stderr ?? ((s: S) => void process.stderr.write(s));
  const prepareTailscale =
    hasTsAuthKeyFile && (opts.via === "tailscale" || opts.via === "auto")
      ? async () => {
          const authKeyFile = rawTsAuthKeyFile as S;
          if (opts.tailscaleBringUp) {
            await opts.tailscaleBringUp(authKeyFile);
            return;
          }
          const loadMod = opts.loadPluginModule ?? loadSiblingPluginModule;
          const mod = await loadMod("net-wireguard", opts.ctx.io.env);
          const bringUp = mod?.bringUpTailscaleWithAuthKeyFile;
          if (typeof bringUp !== "function") {
            writeErr(`${formatMissingTailscalePluginDiagnostic(authKeyFile)}\n`);
            return;
          }
          await (bringUp as (p: S) => Promise<unknown>)(authKeyFile);
        }
      : undefined;
  const chosen = await negotiateTransportWaterfall({
    payload,
    via: opts.via,
    signalUrl,
    turnUrl: opts.turn,
    probeHttp: (u, ms) => defaultProbeHttp(u, ms, opts.ctx.io.fetch),
    ...(prepareTailscale ? { prepareTailscale } : {}),
    connectWebRtc: () =>
      connectWebRtcOverSignal({
        signalUrl,
        controlPubKey: payload.controlPubKey,
        identity,
        pairToken: opts.pair,
        turnUrl: opts.turn,
        bindAddress,
      }),
  });
  const transport = {
    plugin: "p2p-webrtc",
    mode: opts.via,
    config: {
      mode: opts.via,
      controlId: payload.controlId,
      controlPubKey: payload.controlPubKey,
      signalUrl,
      directUrls: payload.directUrls,
      ...(payload.wgHint ? { wgHint: payload.wgHint } : {}),
      ...(opts.turn ? { turnUrl: opts.turn } : {}),
      ...(bindAddress ? { bindAddress } : {}),
      peerKeyPath,
    },
  };
  const baseJoin = {
    token: payload.enrollToken,
    configDir: opts.configDir,
    skipService: opts.skipService,
    ...(opts.name ? { name: opts.name } : {}),
    ...(opts.wallMode ? { wallMode: opts.wallMode } : {}),
    fetchImpl: opts.ctx.io.fetch,
  };
  if (chosen.kind === "webrtc") {
    const proxy = await startLoopbackHttpProxy(chosen.session, { enableControlRpc: true });
    try {
      const j = await opts.ctx.io.joinMachine({ ...baseJoin, controlUrl: proxy.url, transport });
      return { data: { ...j, transport: chosen.transportLabel, controlId: payload.controlId } };
    } finally {
      await proxy.close();
      await chosen.session.close(true);
      W.cleanupIfIdle();
    }
  }
  const j = await opts.ctx.io.joinMachine({
    ...baseJoin,
    controlUrl: chosen.controlUrl,
    ...(opts.via === "auto" ? { transport } : {}),
  });
  return { data: { ...j, transport: chosen.transportLabel, controlId: payload.controlId } };
}
export const pairRunner = autoNegotiateAndJoin;
export const joinWithPairToken = autoNegotiateAndJoin;
