import { WebSocket } from "ws";
import * as W from "./webrtc-session.ts";

// Strict runner-only allowlists: ZERO browser HTTP proxy, ZERO git-receive-pack, ZERO admin routes.
const GIT_RE = /^\/git\/[A-Za-z0-9._-]+\.git\/(info\/refs|git-upload-pack)$/;
const RPC_ALLOW = new Set(
  "GET /v1/health|POST /v1/machines/preflight|POST /v1/machines/enroll".split("|"),
);
const GIT_HDRS = new Set(
  "authorization content-type content-encoding accept git-protocol".split(" "),
);
const RPC_HDRS = new Set(["content-type", "accept"]);
const MAX_CONCURRENT_STREAMS = 16;
const MAX_BODY = 16 * 1024 * 1024;
const MAX_TOTAL_STREAM_BYTES = 16 * 1024 * 1024;
const MAX_NATS_PENDING_FRAMES = 256;
const MAX_NATS_PENDING_BYTES = 4 * 1024 * 1024;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject header/path control characters
const CTRL_RE = /[\x00-\x1f\x7f]/;
const HDR_NAME_RE = /^[A-Za-z0-9-]+$/;

type S = string;
export type ReqHead = Readonly<{ method: S; path: S; headers?: Readonly<Record<S, S>> }>;
type CheckRes = { ok: true; targetPath: S } | { ok: false; status: number; message: S };
export type ControlBridgeOptions = Readonly<{
  localUrl: S;
  natsWsUrl?: S;
  fetchImpl?: typeof fetch;
  onEnrolled?: (machineId: S) => void | Promise<void>;
}>;
export type ControlBridgeHandle = Readonly<{ close(): void }>;

const deny = (status: number, message: S): CheckRes => ({ ok: false, status, message });

// H4: strict runtime validation of REQ_HEAD JSON (method, path, CRLF-free string headers).
export function parseReqHead(raw: Buffer): ReqHead | null {
  let obj: unknown;
  try {
    obj = JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const r = obj as Record<S, unknown>;
  if (typeof r.method !== "string" || !/^[A-Za-z]{3,10}$/.test(r.method)) return null;
  if (typeof r.path !== "string" || !r.path || r.path.length > 2048 || CTRL_RE.test(r.path))
    return null;
  const headers: Record<S, S> = {};
  if (r.headers !== undefined) {
    if (!r.headers || typeof r.headers !== "object" || Array.isArray(r.headers)) return null;
    for (const [k, v] of Object.entries(r.headers as Record<S, unknown>)) {
      if (!HDR_NAME_RE.test(k) || typeof v !== "string" || CTRL_RE.test(v) || v.length > 8192)
        return null;
      headers[k.toLowerCase()] = v;
    }
  }
  return { method: r.method.toUpperCase(), path: r.path, headers };
}

// M2: reject protocol-relative //, backslash, traversal, control chars, and query param pollution.
export function isAllowedGitHttpRequest(method: S, rawPath: S): CheckRes {
  if (
    typeof method !== "string" ||
    typeof rawPath !== "string" ||
    !rawPath.startsWith("/") ||
    rawPath.startsWith("//") ||
    rawPath.includes("\\") ||
    rawPath.includes("..") ||
    CTRL_RE.test(rawPath)
  ) {
    return deny(403, "Forbidden git path.");
  }
  const u = URL.parse(rawPath, "http://127.0.0.1");
  if (u?.origin !== "http://127.0.0.1") return deny(400, "Invalid request URL.");
  const m = method.toUpperCase();
  const svcs = u.searchParams.getAll("service");
  if (u.pathname.includes("git-receive-pack") || svcs.includes("git-receive-pack"))
    return deny(403, "git-receive-pack is blocked.");
  const hit = GIT_RE.exec(u.pathname);
  if (!hit) return deny(403, "Only /git/*.git upload-pack paths are permitted.");
  if (hit[1] === "info/refs") {
    const keys = [...new Set(u.searchParams.keys())];
    if (
      m !== "GET" ||
      keys.length !== 1 ||
      keys[0] !== "service" ||
      svcs.length !== 1 ||
      svcs[0] !== "git-upload-pack"
    )
      return deny(403, "Only GET info/refs?service=git-upload-pack is permitted.");
    return { ok: true, targetPath: `${u.pathname}?service=git-upload-pack` };
  }
  if (m !== "POST") return deny(405, "POST required.");
  if (u.search !== "") return deny(403, "Unexpected query parameters on git-upload-pack.");
  return { ok: true, targetPath: u.pathname };
}

export function isAllowedControlRpcRequest(method: S, rawPath: S): CheckRes {
  if (
    typeof method !== "string" ||
    typeof rawPath !== "string" ||
    !rawPath.startsWith("/") ||
    rawPath.startsWith("//") ||
    rawPath.includes("\\") ||
    rawPath.includes("..") ||
    CTRL_RE.test(rawPath)
  ) {
    return deny(403, "Path not allowed on control-rpc.");
  }
  const u = URL.parse(rawPath, "http://127.0.0.1");
  if (u?.origin !== "http://127.0.0.1" || u.search !== "")
    return deny(403, "Path not allowed on control-rpc.");
  const key = `${method.toUpperCase()} ${u.pathname}`;
  return RPC_ALLOW.has(key) ? { ok: true, targetPath: u.pathname } : deny(403, `Blocked: ${key}`);
}

function bridgeHttp(
  s: W.WebRtcPeerSession,
  ch: W.P2pChannelName,
  base: S,
  fetchFn: typeof fetch,
  check: typeof isAllowedGitHttpRequest,
  hdrAllow: Set<S>,
  onRes?: (path: S, status: number, body: Buffer) => void,
) {
  const streams = new Map<number, { head: ReqHead; chunks: Buffer[]; total: number }>();
  let [totalBuffered, closed] = [0, false];
  const dropStream = (id: number) => {
    const st = streams.get(id);
    if (!st) return undefined;
    streams.delete(id);
    totalBuffered = Math.max(0, totalBuffered - st.total);
    return st;
  };
  const sendF = (id: number, kind: number, p?: Uint8Array) =>
    s.sendPaced(ch, W.encodeHttpFrame(id, kind, p));
  const sendErr = async (id: number, status: number, message: S) => {
    if (closed || !s.isChannelOpen(ch)) return;
    const code = status === 403 ? "FORBIDDEN" : "VALIDATION_ERROR";
    const h = Buffer.from(
      JSON.stringify({ status, headers: { "content-type": "application/json" } }),
    );
    const b = Buffer.from(JSON.stringify({ error: { code, message } }));
    await sendF(id, W.HTTP_FRAME.RES_HEAD, h).catch(() => {});
    await sendF(id, W.HTTP_FRAME.RES_BODY, b).catch(() => {});
    await sendF(id, W.HTTP_FRAME.RES_END).catch(() => {});
  };
  async function run(id: number, head: ReqHead, body: Buffer) {
    try {
      const v = check(head.method, head.path);
      if (!v.ok) return await sendErr(id, v.status, v.message);
      const headers: Record<S, S> = {};
      for (const [k, val] of Object.entries(head.headers ?? {})) {
        const lk = k.toLowerCase();
        if (hdrAllow.has(lk)) headers[lk] = val;
      }
      const m = head.method.toUpperCase();
      const hasBody = m !== "GET" && m !== "HEAD" && body.byteLength > 0;
      const res = await fetchFn(`${base}${v.targetPath}`, {
        method: m,
        headers,
        ...(hasBody ? { body: new Uint8Array(body) } : {}),
      });
      if (closed || !s.isChannelOpen(ch)) return;
      const rh: Record<S, S> = {};
      for (const [k, val] of res.headers)
        if (k !== "transfer-encoding" && k !== "connection") rh[k] = val;
      const hd = Buffer.from(JSON.stringify({ status: res.status, headers: rh }));
      await sendF(id, W.HTTP_FRAME.RES_HEAD, hd);
      const all: Buffer[] = [];
      let collectedBytes = 0;
      if (res.body) {
        const rd = res.body.getReader();
        for (;;) {
          const { done, value } = await rd.read();
          if (done || closed) break;
          if (!value?.byteLength) continue;
          const b = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          if (onRes && collectedBytes + b.byteLength <= 65_536) {
            all.push(b);
            collectedBytes += b.byteLength;
          }
          for (let i = 0; i < b.byteLength; i += W.HTTP_BODY_CHUNK)
            await sendF(id, W.HTTP_FRAME.RES_BODY, b.subarray(i, i + W.HTTP_BODY_CHUNK));
        }
      }
      if (!closed && s.isChannelOpen(ch)) await sendF(id, W.HTTP_FRAME.RES_END);
      if (onRes) onRes(v.targetPath, res.status, Buffer.concat(all));
    } catch (e) {
      await sendErr(id, 502, e instanceof Error ? e.message : "Local upstream failed.");
    }
  }
  // H6: stream-buffered parser handles > 16 KiB REQ_HEAD cleanly.
  const parser = W.createHttpFrameParser(
    (f) => {
      if (closed) return;
      if (f.kind === W.HTTP_FRAME.REQ_HEAD) {
        if (streams.size >= MAX_CONCURRENT_STREAMS) {
          void sendErr(f.streamId, 429, "Too many concurrent streams.");
          return;
        }
        const head = parseReqHead(f.payload);
        if (!head) {
          void sendErr(f.streamId, 400, "Invalid HTTP head.");
          return;
        }
        dropStream(f.streamId);
        streams.set(f.streamId, { head, chunks: [], total: 0 });
      } else if (f.kind === W.HTTP_FRAME.REQ_BODY) {
        const st = streams.get(f.streamId);
        if (!st) return;
        const n = f.payload.byteLength;
        if (st.total + n > MAX_BODY || totalBuffered + n > MAX_TOTAL_STREAM_BYTES) {
          dropStream(f.streamId);
          void sendErr(f.streamId, 413, "Request body limit exceeded.");
          return;
        }
        st.total += n;
        totalBuffered += n;
        st.chunks.push(Buffer.from(f.payload));
      } else if (f.kind === W.HTTP_FRAME.REQ_END) {
        const st = dropStream(f.streamId);
        if (st) void run(f.streamId, st.head, Buffer.concat(st.chunks));
      } else if (f.kind === W.HTTP_FRAME.RST) dropStream(f.streamId);
    },
    () => {
      streams.clear();
      totalBuffered = 0;
    },
  );
  s.onMessage(ch, (raw) => !closed && parser.push(raw));
  return () => {
    closed = true;
    streams.clear();
    totalBuffered = 0;
    parser.reset();
  };
}

export function attachControlBridges(
  s: W.WebRtcPeerSession,
  opts: ControlBridgeOptions,
): ControlBridgeHandle {
  const [base, fetchFn] = [opts.localUrl.replace(/\/+$/, ""), opts.fetchImpl ?? fetch];
  const natsWsUrl = opts.natsWsUrl ?? `${base.replace(/^http/, "ws")}/nats`;
  let [ws, closed, paused, pendingBytes]: [WebSocket | null, boolean, boolean, number] = [
    null,
    false,
    false,
    0,
  ];
  const pending: Buffer[] = [];
  // M6: resume local NATS WS when DataChannel bufferedAmount drains below low watermark.
  s.onBufferedAmountLow("nats", () => {
    if (paused && ws && ws.readyState === WebSocket.OPEN) {
      paused = false;
      ws.resume();
    }
  });
  const openNats = () => {
    if (ws || closed) return;
    const sock = new WebSocket(natsWsUrl);
    ws = sock;
    sock.on("open", () => {
      for (const f of pending.splice(0))
        if (sock.readyState === WebSocket.OPEN) sock.send(f, { binary: true });
      pendingBytes = 0;
    });
    sock.on("message", (d) => {
      if (closed || !s.isChannelOpen("nats")) return;
      const b = Buffer.isBuffer(d)
        ? d
        : d instanceof ArrayBuffer
          ? Buffer.from(d)
          : Buffer.concat(d);
      try {
        s.send("nats", b);
        if (!paused && s.bufferedAmount("nats") >= W.HIGH_WATER_BYTES) {
          paused = true;
          sock.pause();
        }
      } catch {
        sock.close();
      }
    });
    const drop = () => {
      if (ws === sock) {
        ws = null;
        paused = false;
      }
    };
    sock.on("close", drop);
    sock.on("error", drop);
  };
  void s.ready.then(
    () => !closed && openNats(),
    () => {},
  );
  s.onMessage("nats", (d) => {
    if (closed) return;
    openNats();
    if (ws?.readyState === WebSocket.OPEN) ws.send(d, { binary: true });
    else {
      // H5: bounded NATS pending queue prevents OOM when upstream WS is slow/down.
      if (
        pending.length >= MAX_NATS_PENDING_FRAMES ||
        pendingBytes + d.byteLength > MAX_NATS_PENDING_BYTES
      ) {
        void s.close(false);
        return;
      }
      pending.push(Buffer.from(d));
      pendingBytes += d.byteLength;
    }
  });
  s.onChannelClose("nats", () => {
    ws?.close();
    ws = null;
    paused = false;
  });
  const stopGit = bridgeHttp(s, "git-http", base, fetchFn, isAllowedGitHttpRequest, GIT_HDRS);
  const stopRpc = bridgeHttp(
    s,
    "control-rpc",
    base,
    fetchFn,
    isAllowedControlRpcRequest,
    RPC_HDRS,
    (p, st, b) => {
      if (p !== "/v1/machines/enroll" || st !== 200 || !opts.onEnrolled) return;
      try {
        const m = (JSON.parse(b.toString("utf8")) as { machineId?: S }).machineId;
        if (m) void opts.onEnrolled(m);
      } catch {}
    },
  );
  return {
    close() {
      closed = true;
      stopGit();
      stopRpc();
      pending.length = 0;
      pendingBytes = 0;
      ws?.terminate();
      ws = null;
      paused = false;
    },
  };
}
