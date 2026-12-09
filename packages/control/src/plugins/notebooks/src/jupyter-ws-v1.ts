import { ThermiteError } from "@thermite/core/errors";

export const JUPYTER_WS_V1_SUBPROTOCOL = "v1.kernel.websocket.jupyter.org" as const;

export type JupyterChannel = "shell" | "iopub" | "stdin" | "control" | "hb" | string;

export interface JupyterHeader {
  msg_id: string;
  msg_type: string;
  username?: string;
  session?: string;
  date?: string;
  version?: string;
  [key: string]: unknown;
}

export interface JupyterWireMessage {
  channel: JupyterChannel;
  header: JupyterHeader;
  parent_header: Record<string, unknown>;
  metadata: Record<string, unknown>;
  content: Record<string, unknown>;
  buffers?: readonly Uint8Array[];
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseJsonRecord(bytes: Uint8Array, label: string): Record<string, unknown> {
  const txt = textDecoder.decode(bytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(txt);
  } catch {
    throw new ThermiteError("VALIDATION_ERROR", `Malformed Jupyter ${label} JSON.`);
  }
  if (!isRecord(parsed)) {
    throw new ThermiteError("VALIDATION_ERROR", `Jupyter ${label} must be a JSON object.`);
  }
  return parsed;
}

function toUint8Array(raw: Uint8Array | ArrayBuffer | ArrayBufferView): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
}

/**
 * Encodes a Jupyter Messaging v5.3 message into the binary `v1.kernel.websocket.jupyter.org`
 * frame format:
 *   [u64 LE offset_count]
 *   [u64 LE offset_0 .. offset_{offset_count - 1}]
 *   [channel UTF-8][header JSON][parent_header JSON][metadata JSON][content JSON][...buffers]
 *
 * Matches `@jupyterlab/services` `serializeV1KernelWebsocketJupyterOrg` and `jupyter_server`
 * `serialize_msg_to_ws_v1` byte-for-byte (`offset_count = 6 + buffers.length`, where the last
 * offset equals total frame byte length).
 */
export function encodeJupyterWsV1(msg: JupyterWireMessage): Uint8Array {
  const channelBytes = textEncoder.encode(String(msg.channel || "iopub"));
  const headerBytes = textEncoder.encode(JSON.stringify(msg.header ?? {}));
  const parentBytes = textEncoder.encode(JSON.stringify(msg.parent_header ?? {}));
  const metaBytes = textEncoder.encode(JSON.stringify(msg.metadata ?? {}));
  const contentBytes = textEncoder.encode(JSON.stringify(msg.content ?? {}));
  const buffers = (msg.buffers ?? []).map(toUint8Array);

  const parts: Uint8Array[] = [
    channelBytes,
    headerBytes,
    parentBytes,
    metaBytes,
    contentBytes,
    ...buffers,
  ];
  // 5 fixed parts + N binary buffers -> 6 + N offsets (including end-of-frame sentinel offset).
  const offsetCount = parts.length + 1;
  const tableBytes = (1 + offsetCount) * 8;
  let totalBytes = tableBytes;
  for (const part of parts) totalBytes += part.byteLength;

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setBigUint64(0, BigInt(offsetCount), true);

  let cursor = tableBytes;
  for (let i = 0; i < parts.length; i += 1) {
    view.setBigUint64((1 + i) * 8, BigInt(cursor), true);
    const part = parts[i];
    if (part && part.byteLength > 0) {
      out.set(part, cursor);
      cursor += part.byteLength;
    }
  }
  view.setBigUint64((1 + parts.length) * 8, BigInt(cursor), true);
  return out;
}

/**
 * Decodes a binary `v1.kernel.websocket.jupyter.org` WebSocket frame into a JupyterWireMessage.
 */
export function decodeJupyterWsV1(frame: Uint8Array): JupyterWireMessage {
  if (frame.byteLength < 8) {
    throw new ThermiteError("VALIDATION_ERROR", "Truncated v1 Jupyter WS binary frame.");
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const offsetCountBig = view.getBigUint64(0, true);
  if (offsetCountBig < 6n || offsetCountBig > 1024n) {
    throw new ThermiteError("VALIDATION_ERROR", "Invalid v1 Jupyter WS offset count.");
  }
  const offsetCount = Number(offsetCountBig);
  const tableBytes = (1 + offsetCount) * 8;
  if (frame.byteLength < tableBytes) {
    throw new ThermiteError("VALIDATION_ERROR", "Truncated v1 Jupyter WS offset table.");
  }

  const offsets: number[] = [];
  for (let i = 0; i < offsetCount; i += 1) {
    const offBig = view.getBigUint64((1 + i) * 8, true);
    const off = Number(offBig);
    if (!Number.isSafeInteger(off) || off < tableBytes || off > frame.byteLength) {
      throw new ThermiteError("VALIDATION_ERROR", "Out-of-bounds v1 Jupyter WS offset.");
    }
    if (i > 0 && off < (offsets[i - 1] ?? 0)) {
      throw new ThermiteError("VALIDATION_ERROR", "Non-monotonic v1 Jupyter WS offset table.");
    }
    offsets.push(off);
  }

  const slice = (idx: number): Uint8Array => {
    const start = offsets[idx] ?? frame.byteLength;
    const end = offsets[idx + 1] ?? frame.byteLength;
    return frame.subarray(start, end);
  };

  const channel = textDecoder.decode(slice(0));
  const headerObj = parseJsonRecord(slice(1), "header");
  const parentObj = parseJsonRecord(slice(2), "parent_header");
  const metaObj = parseJsonRecord(slice(3), "metadata");
  const contentObj = parseJsonRecord(slice(4), "content");

  const buffers: Uint8Array[] = [];
  for (let i = 5; i < offsets.length - 1; i += 1) {
    const start = offsets[i] ?? frame.byteLength;
    const end = offsets[i + 1] ?? frame.byteLength;
    buffers.push(frame.slice(start, end));
  }

  return {
    channel,
    header: headerObj as JupyterHeader,
    parent_header: parentObj,
    metadata: metaObj,
    content: contentObj,
    ...(buffers.length > 0 ? { buffers } : {}),
  };
}

/**
 * Decodes legacy Jupyter WebSocket binary framing (`u32 BE` count + offsets + JSON + buffers).
 */
export function decodeJupyterWsLegacyBinary(frame: Uint8Array): JupyterWireMessage {
  if (frame.byteLength < 12) {
    throw new ThermiteError("VALIDATION_ERROR", "Truncated legacy Jupyter WS binary frame.");
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const nbufs = view.getUint32(0, false);
  if (nbufs < 1 || nbufs > 1024) {
    throw new ThermiteError("VALIDATION_ERROR", "Invalid legacy Jupyter WS buffer count.");
  }
  const tableBytes = (1 + nbufs) * 4;
  if (frame.byteLength < tableBytes) {
    throw new ThermiteError("VALIDATION_ERROR", "Truncated legacy Jupyter WS offset table.");
  }
  const offsets: number[] = [];
  for (let i = 0; i < nbufs; i += 1) {
    const off = view.getUint32((1 + i) * 4, false);
    if (off < tableBytes || off > frame.byteLength) {
      throw new ThermiteError("VALIDATION_ERROR", "Out-of-bounds legacy Jupyter WS offset.");
    }
    offsets.push(off);
  }
  const jsonStart = offsets[0] ?? tableBytes;
  const jsonEnd = offsets[1] ?? frame.byteLength;
  const parsed = parseJsonRecord(frame.subarray(jsonStart, jsonEnd), "legacy frame");
  const buffers: Uint8Array[] = [];
  for (let i = 1; i < nbufs; i += 1) {
    const start = offsets[i] ?? frame.byteLength;
    const end = offsets[i + 1] ?? frame.byteLength;
    buffers.push(frame.slice(start, end));
  }
  return {
    channel: typeof parsed.channel === "string" ? parsed.channel : "shell",
    header: (isRecord(parsed.header) ? parsed.header : {}) as JupyterHeader,
    parent_header: isRecord(parsed.parent_header) ? parsed.parent_header : {},
    metadata: isRecord(parsed.metadata) ? parsed.metadata : {},
    content: isRecord(parsed.content) ? parsed.content : {},
    ...(buffers.length > 0 ? { buffers } : {}),
  };
}

/**
 * Encodes a legacy Jupyter WebSocket frame (JSON text when no binary buffers; legacy binary when
 * buffers are present).
 */
export function encodeJupyterWsLegacy(msg: JupyterWireMessage): string | Uint8Array {
  const payload = {
    channel: msg.channel,
    header: msg.header,
    parent_header: msg.parent_header,
    metadata: msg.metadata,
    content: msg.content,
  };
  const buffers = (msg.buffers ?? []).map(toUint8Array);
  if (buffers.length === 0) {
    return JSON.stringify(payload);
  }
  const jsonBytes = textEncoder.encode(JSON.stringify(payload));
  const nbufs = 1 + buffers.length;
  const tableBytes = (1 + nbufs) * 4;
  let totalBytes = tableBytes + jsonBytes.byteLength;
  for (const b of buffers) totalBytes += b.byteLength;

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, nbufs, false);

  let cursor = tableBytes;
  view.setUint32(4, cursor, false);
  out.set(jsonBytes, cursor);
  cursor += jsonBytes.byteLength;

  for (let i = 0; i < buffers.length; i += 1) {
    view.setUint32((2 + i) * 4, cursor, false);
    const b = buffers[i];
    if (b && b.byteLength > 0) {
      out.set(b, cursor);
      cursor += b.byteLength;
    }
  }
  return out;
}

export function decodeJupyterWsFrame(
  raw: string | Uint8Array,
  subprotocol?: string,
): JupyterWireMessage {
  if (typeof raw === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ThermiteError("VALIDATION_ERROR", "Malformed Jupyter JSON WS frame.");
    }
    if (!isRecord(parsed)) {
      throw new ThermiteError("VALIDATION_ERROR", "Jupyter JSON WS frame must be an object.");
    }
    const rawBufs = Array.isArray(parsed.buffers) ? parsed.buffers : [];
    const buffers: Uint8Array[] = [];
    for (const item of rawBufs) {
      if (typeof item === "string") {
        buffers.push(new Uint8Array(Buffer.from(item, "base64")));
      }
    }
    return {
      channel: typeof parsed.channel === "string" ? parsed.channel : "shell",
      header: (isRecord(parsed.header) ? parsed.header : {}) as JupyterHeader,
      parent_header: isRecord(parsed.parent_header) ? parsed.parent_header : {},
      metadata: isRecord(parsed.metadata) ? parsed.metadata : {},
      content: isRecord(parsed.content) ? parsed.content : {},
      ...(buffers.length > 0 ? { buffers } : {}),
    };
  }
  if (subprotocol === JUPYTER_WS_V1_SUBPROTOCOL) {
    return decodeJupyterWsV1(raw);
  }
  // Auto-detect if a client sent UTF-8 JSON inside a binary frame or v1 vs legacy binary.
  if (raw.byteLength >= 8) {
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const maybeV1Count = view.getBigUint64(0, true);
    if (maybeV1Count >= 6n && maybeV1Count <= 1024n) {
      const tableBytes = (1 + Number(maybeV1Count)) * 8;
      if (raw.byteLength >= tableBytes) {
        const firstOff = Number(view.getBigUint64(8, true));
        if (firstOff === tableBytes) {
          return decodeJupyterWsV1(raw);
        }
      }
    }
  }
  return decodeJupyterWsLegacyBinary(raw);
}

export function encodeJupyterWsFrame(
  msg: JupyterWireMessage,
  subprotocol?: string,
): string | Uint8Array {
  if (subprotocol === JUPYTER_WS_V1_SUBPROTOCOL) {
    return encodeJupyterWsV1(msg);
  }
  return encodeJupyterWsLegacy(msg);
}
