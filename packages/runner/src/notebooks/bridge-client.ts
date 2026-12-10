import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, rm } from "node:fs/promises";
import net from "node:net";
import { dirname } from "node:path";
import { NOTEBOOK_MAX_MESSAGE_BYTES, NOTEBOOK_TRUNCATION_NOTICE } from "./chunker.ts";

export const DEFAULT_IOPUB_COALESCE_MS = 50;
export const DEFAULT_MAX_IOPUB_MSGS_PER_SEC = 200;
export const DEFAULT_MAX_STREAM_BYTES_PER_EXEC = 2 * 1024 * 1024;
export const DEFAULT_STREAM_TAIL_BYTES = 32 * 1024;
export const DEFAULT_BRIDGE_AUTH_TIMEOUT_MS = 10_000;
const MAX_AUTH_FRAME_BYTES = 64 * 1024;
const MAX_BRIDGE_LINE_BYTES = NOTEBOOK_MAX_MESSAGE_BYTES + 8 * 1024 * 1024;
const MAX_TRACKED_EXECS = 64;

export type JupyterChannel = "shell" | "iopub" | "stdin" | "control";

export type JupyterWireMessage = Readonly<{
  channel: JupyterChannel;
  header: Readonly<Record<string, unknown>>;
  parent_header: Readonly<Record<string, unknown>>;
  metadata: Readonly<Record<string, unknown>>;
  content: Readonly<Record<string, unknown>>;
  buffers?: readonly string[];
}>;

export type BridgeInboundEvent =
  | Readonly<{ type: "ready"; kernelPid?: number; kernelName?: string }>
  | Readonly<{ type: "restarted"; kernelPid?: number }>
  | Readonly<{ type: "ack"; op: string }>
  | Readonly<{ type: "pong"; kernelPid?: number; alive: boolean }>
  | Readonly<{ type: "kernel_died"; kernelPid?: number }>
  | Readonly<{ type: "error"; code: string; detail: string }>
  | Readonly<{ type: "msg"; msg: JupyterWireMessage }>;

export type IopubCoalescerOptions = Readonly<{
  windowMs?: number;
  maxMsgsPerSec?: number;
  maxStreamBytesPerExec?: number;
  tailBytes?: number;
  now?: () => number;
  onEmit: (msg: JupyterWireMessage) => void;
}>;

export type IopubCoalescer = Readonly<{
  push(msg: JupyterWireMessage): void;
  flush(): void;
  close(): void;
}>;

export type NotebookBridgeServerOptions = Readonly<{
  socketPath: string;
  authToken?: string;
  dirMode?: number;
  socketMode?: number;
  authTimeoutMs?: number;
  coalesceWindowMs?: number;
  maxMsgsPerSec?: number;
  maxStreamBytesPerExec?: number;
  now?: () => number;
  onEvent: (ev: BridgeInboundEvent) => void;
  onDisconnect?: (err?: Error) => void;
}>;

export type NotebookBridgeServer = Readonly<{
  readonly socketPath: string;
  readonly authToken: string;
  isAuthenticated(): boolean;
  sendMessage(msg: JupyterWireMessage): boolean;
  sendControl(frame: Readonly<Record<string, unknown>>): boolean;
  flush(): void;
  close(): Promise<void>;
}>;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isJupyterChannel(v: unknown): v is JupyterChannel {
  return v === "shell" || v === "iopub" || v === "stdin" || v === "control";
}

function constantTimeTokenMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.byteLength === 0 || a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

/**
 * Applies terminal `\r` carriage-return overwrite semantics (used by `tqdm` progress bars)
 * while normalizing `\r\n` to `\n` and keeping a single trailing `\r` so subsequent chunks
 * across coalescing windows overwrite cleanly too.
 */
export function applyCarriageReturnCoalesce(existing: string, incoming: string): string {
  if (!incoming) return existing;
  let base = existing;
  let next = incoming;
  if (base.endsWith("\r") && next.startsWith("\n")) {
    base = base.slice(0, -1);
  }
  next = next.replaceAll("\r\n", "\n");
  if (!base.includes("\r") && !next.includes("\r")) {
    return base + next;
  }
  const combined = base + next;
  const trailingCr = combined.endsWith("\r");
  const lines = combined.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!line.includes("\r")) continue;
    const isLast = i === lines.length - 1;
    const parts = line.split("\r");
    // Find the last non-empty segment on this line; if line ended with `\r` and is the
    // final line, keep the last non-empty text plus a single trailing `\r`.
    let kept = "";
    for (let j = parts.length - 1; j >= 0; j -= 1) {
      const seg = parts[j] ?? "";
      if (seg.length > 0) {
        kept = seg;
        break;
      }
    }
    lines[i] = isLast && trailingCr ? `${kept}\r` : kept;
  }
  return lines.join("\n");
}

function sliceUtf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  let end = maxBytes;
  const minIdx = Math.max(0, end - 4);
  let i = end - 1;
  while (i > minIdx && ((buf[i] ?? 0) & 0xc0) === 0x80) i -= 1;
  const lead = buf[i] ?? 0;
  const seqLen =
    lead < 0x80
      ? 1
      : (lead & 0xe0) === 0xc0
        ? 2
        : (lead & 0xf0) === 0xe0
          ? 3
          : (lead & 0xf8) === 0xf0
            ? 4
            : 1;
  if (end - i < seqLen) end = i;
  return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  let start = buf.byteLength - maxBytes;
  const lim = Math.min(buf.byteLength, start + 3);
  while (start < lim && ((buf[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

type PendingStream = {
  parentMsgId: string;
  streamName: "stdout" | "stderr";
  header: Readonly<Record<string, unknown>>;
  parent_header: Readonly<Record<string, unknown>>;
  metadata: Readonly<Record<string, unknown>>;
  text: string;
};

type ExecStreamState = {
  emittedBytes: number;
  truncated: boolean;
  omittedBytes: number;
  tailText: string;
  lastStreamName: "stdout" | "stderr";
  lastHeader: Readonly<Record<string, unknown>>;
  lastParentHeader: Readonly<Record<string, unknown>>;
};

const CRITICAL_IOPUB_MSG_TYPES = new Set([
  "status",
  "execute_input",
  "error",
  "clear_output",
  "comm_open",
  "comm_msg",
  "comm_close",
  "shutdown_reply",
]);

/**
 * Coalesces high-rate `iopub` stream output over `windowMs` (default 50 ms) with `\r` and
 * `clear_output` awareness, caps non-critical `iopub` messages at `maxMsgsPerSec` (default 200),
 * and bounds per-cell stream output at `maxStreamBytesPerExec` (default 2 MiB, head + tail).
 */
export function createIopubCoalescer(opts: IopubCoalescerOptions): IopubCoalescer {
  const windowMs = Math.max(1, Math.floor(opts.windowMs ?? DEFAULT_IOPUB_COALESCE_MS));
  const maxMsgsPerSec = Math.max(
    1,
    Math.floor(opts.maxMsgsPerSec ?? DEFAULT_MAX_IOPUB_MSGS_PER_SEC),
  );
  const maxStreamBytes = Math.max(
    64,
    Math.floor(opts.maxStreamBytesPerExec ?? DEFAULT_MAX_STREAM_BYTES_PER_EXEC),
  );
  const tailBudget = Math.min(
    Math.max(32, Math.floor(opts.tailBytes ?? DEFAULT_STREAM_TAIL_BYTES)),
    Math.max(32, Math.floor(maxStreamBytes / 2)),
  );
  const now = opts.now ?? Date.now;

  let pending: PendingStream | null = null;
  let flushTimer: NodeJS.Timeout | null = null;
  let closed = false;
  const execStates = new Map<string, ExecStreamState>();
  const recentTimestamps: number[] = [];
  let rateNoticeEmittedWindowStart = -1;

  const getParentMsgId = (msg: JupyterWireMessage): string => {
    const id = msg.parent_header.msg_id;
    return typeof id === "string" && id.length > 0 ? id : "__root__";
  };

  const getOrCreateExecState = (
    parentMsgId: string,
    streamName: "stdout" | "stderr",
    msg: JupyterWireMessage,
  ): ExecStreamState => {
    let st = execStates.get(parentMsgId);
    if (!st) {
      if (execStates.size >= MAX_TRACKED_EXECS) {
        const oldestKey = execStates.keys().next().value;
        if (oldestKey !== undefined) execStates.delete(oldestKey);
      }
      st = {
        emittedBytes: 0,
        truncated: false,
        omittedBytes: 0,
        tailText: "",
        lastStreamName: streamName,
        lastHeader: msg.header,
        lastParentHeader: msg.parent_header,
      };
      execStates.set(parentMsgId, st);
    }
    st.lastStreamName = streamName;
    st.lastHeader = msg.header;
    st.lastParentHeader = msg.parent_header;
    return st;
  };

  const pruneRateWindow = (nowMs: number) => {
    const cutoff = nowMs - 1_000;
    while (recentTimestamps.length > 0 && (recentTimestamps[0] ?? 0) <= cutoff) {
      recentTimestamps.shift();
    }
  };

  const emitWithRateCheck = (msg: JupyterWireMessage, critical: boolean): boolean => {
    if (closed) return false;
    const nowMs = now();
    pruneRateWindow(nowMs);
    if (!critical && recentTimestamps.length >= maxMsgsPerSec) {
      if (nowMs - rateNoticeEmittedWindowStart >= 1_000) {
        rateNoticeEmittedWindowStart = nowMs;
        recentTimestamps.push(nowMs);
        opts.onEmit({
          channel: "iopub",
          header: { ...msg.header, msg_type: "stream" },
          parent_header: msg.parent_header,
          metadata: {},
          content: {
            name: "stderr",
            text: `\n[Thermite] Rate-limited high-frequency iopub output (>${maxMsgsPerSec} msgs/s).\n`,
          },
        });
      }
      return false;
    }
    recentTimestamps.push(nowMs);
    opts.onEmit(msg);
    return true;
  };

  const clearFlushTimer = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const flushPending = () => {
    clearFlushTimer();
    if (!pending) return;
    const cur = pending;
    pending = null;
    if (!cur.text) return;
    emitWithRateCheck(
      {
        channel: "iopub",
        header: cur.header,
        parent_header: cur.parent_header,
        metadata: cur.metadata,
        content: { name: cur.streamName, text: cur.text },
      },
      false,
    );
  };

  const emitExecTruncationTail = (parentMsgId: string) => {
    const st = execStates.get(parentMsgId);
    if (!st) return;
    if (st.truncated && st.omittedBytes > 0) {
      const marker = `\n[Thermite] ... ${st.omittedBytes} bytes of stream output omitted (${Math.round(maxStreamBytes / 1024)} KiB cell limit) ...\n`;
      const text = st.tailText ? `${marker}${st.tailText}` : marker;
      emitWithRateCheck(
        {
          channel: "iopub",
          header: { ...st.lastHeader, msg_type: "stream" },
          parent_header: st.lastParentHeader,
          metadata: {},
          content: { name: st.lastStreamName, text },
        },
        true,
      );
    }
    execStates.delete(parentMsgId);
  };

  const scheduleFlush = () => {
    if (flushTimer || closed) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushPending();
    }, windowMs);
    flushTimer.unref?.();
  };

  const push = (msg: JupyterWireMessage) => {
    if (closed) return;
    if (msg.channel !== "iopub") {
      flushPending();
      opts.onEmit(msg);
      return;
    }

    const msgType = typeof msg.header.msg_type === "string" ? msg.header.msg_type : "";
    const parentMsgId = getParentMsgId(msg);

    if (msgType === "stream") {
      const rawName = msg.content.name;
      const streamName: "stdout" | "stderr" = rawName === "stderr" ? "stderr" : "stdout";
      const rawText = typeof msg.content.text === "string" ? msg.content.text : "";
      if (!rawText) return;

      const st = getOrCreateExecState(parentMsgId, streamName, msg);
      const textBytes = Buffer.byteLength(rawText, "utf8");

      if (st.truncated) {
        st.omittedBytes += textBytes;
        st.tailText = sliceUtf8Tail(applyCarriageReturnCoalesce(st.tailText, rawText), tailBudget);
        return;
      }

      // Compute pending bytes for this exec if pending belongs to this same parent.
      const pendingBytes =
        pending && pending.parentMsgId === parentMsgId
          ? Buffer.byteLength(pending.text, "utf8")
          : 0;

      if (pending && (pending.parentMsgId !== parentMsgId || pending.streamName !== streamName)) {
        flushPending();
      }

      const nextCombined = pending ? applyCarriageReturnCoalesce(pending.text, rawText) : rawText;
      const nextCombinedBytes = Buffer.byteLength(nextCombined, "utf8");
      const projectedTotal = st.emittedBytes - pendingBytes + nextCombinedBytes;

      if (projectedTotal > maxStreamBytes) {
        // Keep the head within budget, mark truncated, and capture the tail.
        const allowedForPending = Math.max(0, maxStreamBytes - (st.emittedBytes - pendingBytes));
        const head = sliceUtf8Head(nextCombined, allowedForPending);
        const headBytes = Buffer.byteLength(head, "utf8");
        const overflowBytes = Math.max(1, nextCombinedBytes - headBytes);
        st.emittedBytes = st.emittedBytes - pendingBytes + headBytes;
        st.truncated = true;
        st.omittedBytes = overflowBytes;
        st.tailText = sliceUtf8Tail(nextCombined, tailBudget);
        if (head) {
          pending = {
            parentMsgId,
            streamName,
            header: msg.header,
            parent_header: msg.parent_header,
            metadata: msg.metadata,
            text: head,
          };
          flushPending();
        } else {
          pending = null;
          clearFlushTimer();
        }
        return;
      }

      st.emittedBytes = projectedTotal;
      pending = {
        parentMsgId,
        streamName,
        header: msg.header,
        parent_header: msg.parent_header,
        metadata: msg.metadata,
        text: nextCombined,
      };
      scheduleFlush();
      return;
    }

    if (msgType === "clear_output") {
      const wait = msg.content.wait === true;
      if (!wait && pending && pending.parentMsgId === parentMsgId) {
        // Immediate clear: drop pre-clear buffered text rather than shipping dead output.
        pending = null;
        clearFlushTimer();
      } else {
        flushPending();
      }
      execStates.delete(parentMsgId);
      emitWithRateCheck(msg, true);
      return;
    }

    // Preserve causal order: flush pending stream before any non-stream message.
    flushPending();

    if (msgType === "status" && msg.content.execution_state === "idle") {
      emitExecTruncationTail(parentMsgId);
      emitWithRateCheck(msg, true);
      return;
    }

    emitWithRateCheck(msg, CRITICAL_IOPUB_MSG_TYPES.has(msgType));
  };

  const flush = () => {
    flushPending();
    for (const parentMsgId of [...execStates.keys()]) {
      emitExecTruncationTail(parentMsgId);
    }
  };

  const close = () => {
    if (closed) return;
    flush();
    closed = true;
    clearFlushTimer();
    pending = null;
    execStates.clear();
  };

  return { push, flush, close };
}

/**
 * Runner-hosted Unix domain socket server bridging a single in-wall `bridge.py` process.
 * Enforces `0700` parent directory, `0660` socket permissions, constant-time 32-byte token
 * authentication on the first frame, and `\r`/`clear_output`-aware `iopub` coalescing.
 */
export async function createNotebookBridgeServer(
  opts: NotebookBridgeServerOptions,
): Promise<NotebookBridgeServer> {
  const authToken = opts.authToken?.trim() || randomBytes(32).toString("hex");
  const authTimeoutMs = Math.max(
    100,
    Math.floor(opts.authTimeoutMs ?? DEFAULT_BRIDGE_AUTH_TIMEOUT_MS),
  );

  const dirMode = opts.dirMode ?? 0o700;
  await mkdir(dirname(opts.socketPath), { recursive: true, mode: dirMode });
  await chmod(dirname(opts.socketPath), dirMode);
  await rm(opts.socketPath, { force: true });

  const coalescer = createIopubCoalescer({
    windowMs: opts.coalesceWindowMs,
    maxMsgsPerSec: opts.maxMsgsPerSec,
    maxStreamBytesPerExec: opts.maxStreamBytesPerExec,
    now: opts.now,
    onEmit: (msg) => opts.onEvent({ type: "msg", msg }),
  });

  let activeConn: net.Socket | null = null;
  let hasAuthenticatedOnce = false;
  let closed = false;
  const openSockets = new Set<net.Socket>();

  const handleLine = (
    sock: net.Socket,
    rawLine: string,
    state: { authed: boolean; timer: NodeJS.Timeout | null },
  ) => {
    if (!rawLine.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      if (!state.authed) sock.destroy();
      return;
    }
    if (!isRecord(parsed)) {
      if (!state.authed) sock.destroy();
      return;
    }

    if (!state.authed) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      const token = typeof parsed.token === "string" ? parsed.token : "";
      if (
        hasAuthenticatedOnce ||
        parsed.type !== "auth" ||
        !constantTimeTokenMatch(authToken, token) ||
        activeConn !== null
      ) {
        sock.destroy();
        return;
      }
      hasAuthenticatedOnce = true;
      state.authed = true;
      activeConn = sock;
      sock.write('{"type":"auth_ok"}\n');
      return;
    }

    const ftype = parsed.type;
    if (ftype === "msg") {
      if (!isJupyterChannel(parsed.channel)) return;
      const header = isRecord(parsed.header) ? parsed.header : {};
      const parent_header = isRecord(parsed.parent_header) ? parsed.parent_header : {};
      const metadata = isRecord(parsed.metadata) ? parsed.metadata : {};
      const content = isRecord(parsed.content) ? parsed.content : {};
      const buffers = Array.isArray(parsed.buffers)
        ? parsed.buffers.filter((b): b is string => typeof b === "string")
        : undefined;
      const msg: JupyterWireMessage = {
        channel: parsed.channel,
        header,
        parent_header,
        metadata,
        content,
        ...(buffers && buffers.length > 0 ? { buffers } : {}),
      };
      if (Buffer.byteLength(rawLine, "utf8") > NOTEBOOK_MAX_MESSAGE_BYTES) {
        coalescer.push({
          channel: "iopub",
          header: { ...header, msg_type: "stream" },
          parent_header,
          metadata: {},
          content: { name: "stderr", text: `\n${NOTEBOOK_TRUNCATION_NOTICE}\n` },
        });
        return;
      }
      coalescer.push(msg);
      return;
    }
    if (ftype === "ready") {
      opts.onEvent({
        type: "ready",
        ...(typeof parsed.kernel_pid === "number" ? { kernelPid: parsed.kernel_pid } : {}),
        ...(typeof parsed.kernel_name === "string" ? { kernelName: parsed.kernel_name } : {}),
      });
      return;
    }
    if (ftype === "restarted") {
      opts.onEvent({
        type: "restarted",
        ...(typeof parsed.kernel_pid === "number" ? { kernelPid: parsed.kernel_pid } : {}),
      });
      return;
    }
    if (ftype === "ack" && typeof parsed.op === "string") {
      opts.onEvent({ type: "ack", op: parsed.op });
      return;
    }
    if (ftype === "pong") {
      opts.onEvent({
        type: "pong",
        ...(typeof parsed.kernel_pid === "number" ? { kernelPid: parsed.kernel_pid } : {}),
        alive: parsed.alive === true,
      });
      return;
    }
    if (ftype === "kernel_died") {
      coalescer.flush();
      opts.onEvent({
        type: "kernel_died",
        ...(typeof parsed.kernel_pid === "number" ? { kernelPid: parsed.kernel_pid } : {}),
      });
      return;
    }
    if (ftype === "error") {
      opts.onEvent({
        type: "error",
        code: typeof parsed.code === "string" ? parsed.code : "BRIDGE_ERROR",
        detail: typeof parsed.detail === "string" ? parsed.detail : "Unknown bridge error",
      });
    }
  };

  const server = net.createServer((sock) => {
    if (closed) {
      sock.destroy();
      return;
    }
    openSockets.add(sock);
    const state: { authed: boolean; timer: NodeJS.Timeout | null } = {
      authed: false,
      timer: null,
    };
    state.timer = setTimeout(() => {
      if (!state.authed && !sock.destroyed) sock.destroy();
    }, authTimeoutMs);
    state.timer.unref?.();

    let buf = Buffer.alloc(0);
    let lastErr: Error | undefined;

    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const limit = state.authed ? MAX_BRIDGE_LINE_BYTES : MAX_AUTH_FRAME_BYTES;
      let nlIdx = buf.indexOf(0x0a);
      while (nlIdx !== -1) {
        const lineBuf = buf.subarray(0, nlIdx);
        buf = buf.subarray(nlIdx + 1);
        if (lineBuf.byteLength > limit) {
          if (!state.authed) {
            sock.destroy();
            return;
          }
          coalescer.push({
            channel: "iopub",
            header: { msg_type: "stream" },
            parent_header: {},
            metadata: {},
            content: { name: "stderr", text: `\n${NOTEBOOK_TRUNCATION_NOTICE}\n` },
          });
        } else {
          handleLine(sock, lineBuf.toString("utf8"), state);
        }
        if (sock.destroyed) return;
        nlIdx = buf.indexOf(0x0a);
      }
      if (buf.byteLength > limit) {
        sock.destroy();
      }
    });

    sock.on("error", (err) => {
      lastErr = err;
    });

    sock.once("close", () => {
      openSockets.delete(sock);
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      if (activeConn === sock) {
        activeConn = null;
        coalescer.flush();
        if (!closed) opts.onDisconnect?.(lastErr);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });

  await chmod(opts.socketPath, opts.socketMode ?? 0o660);

  const sendControl = (frame: Readonly<Record<string, unknown>>): boolean => {
    if (closed || !activeConn || activeConn.destroyed || !activeConn.writable) return false;
    activeConn.write(`${JSON.stringify(frame)}\n`);
    return true;
  };

  return {
    socketPath: opts.socketPath,
    authToken,
    isAuthenticated: () => activeConn !== null && !activeConn.destroyed,
    sendMessage: (msg) =>
      sendControl({
        type: "msg",
        channel: msg.channel,
        header: msg.header,
        parent_header: msg.parent_header,
        metadata: msg.metadata,
        content: msg.content,
        ...(msg.buffers?.length ? { buffers: msg.buffers } : {}),
      }),
    sendControl,
    flush: () => coalescer.flush(),
    async close() {
      if (closed) return;
      closed = true;
      coalescer.close();
      for (const s of openSockets) s.destroy();
      openSockets.clear();
      activeConn = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(opts.socketPath, { force: true }).catch(() => {});
    },
  };
}
