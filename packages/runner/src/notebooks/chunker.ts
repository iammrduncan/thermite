import { createHash, randomUUID } from "node:crypto";

export const NOTEBOOK_MAX_NATS_FRAME_BYTES = 512 * 1024;
export const NOTEBOOK_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
export const NOTEBOOK_MAX_SESSION_BUFFER_BYTES = 32 * 1024 * 1024;
export const NOTEBOOK_CHUNK_TTL_MS = 15_000;
export const NOTEBOOK_MAX_CHUNKS_PER_MESSAGE = 128;
export const NOTEBOOK_TRUNCATION_NOTICE =
  "[Thermite] Output exceeded 16 MiB display limit and was truncated.";

const CHUNK_ENVELOPE_OVERHEAD_BYTES = 512;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const [enc, dec] = [new TextEncoder(), new TextDecoder()];

export type NotebookChunkFrame = Readonly<{
  v: 1;
  kind: "chunk";
  transferId: string;
  index: number;
  total: number;
  sha256: string;
  dataB64: string;
}>;

export type EncodeNotebookFramesOptions = Readonly<{
  maxFrameBytes?: number;
  maxMessageBytes?: number;
  transferId?: string;
}>;

export type EncodeNotebookFramesResult =
  | Readonly<{
      ok: true;
      chunked: boolean;
      frames: readonly Uint8Array[];
      totalBytes: number;
    }>
  | Readonly<{
      ok: false;
      reason: "exceeds_max_message_bytes";
      totalBytes: number;
      limitBytes: number;
      notice: string;
    }>;

export type ReassembleDropReason =
  | "exceeds_max_message_bytes"
  | "exceeds_session_buffer_bytes"
  | "invalid_chunk"
  | "chunk_metadata_mismatch"
  | "sha256_mismatch";

export type ReassemblePushResult =
  | Readonly<{ status: "complete"; payload: Uint8Array; chunked: boolean }>
  | Readonly<{ status: "pending"; transferId: string; received: number; total: number }>
  | Readonly<{ status: "dropped"; reason: ReassembleDropReason; transferId?: string }>;

export type NotebookChunkReassemblerOptions = Readonly<{
  maxMessageBytes?: number;
  maxSessionBytes?: number;
  ttlMs?: number;
  now?: () => number;
}>;

export type NotebookChunkReassembler = Readonly<{
  push(frameBytes: Uint8Array, sessionKey?: string): ReassemblePushResult;
  evictExpired(nowMs?: number): number;
  clearSession(sessionKey: string): void;
  stats(): Readonly<{ pendingTransfers: number; bufferedBytes: number }>;
}>;

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNotebookChunkFrame(value: unknown): value is NotebookChunkFrame {
  if (!isObjectRecord(value)) return false;
  return (
    value.v === 1 &&
    value.kind === "chunk" &&
    typeof value.transferId === "string" &&
    value.transferId.length > 0 &&
    value.transferId.length <= 128 &&
    typeof value.index === "number" &&
    Number.isInteger(value.index) &&
    typeof value.total === "number" &&
    Number.isInteger(value.total) &&
    typeof value.sha256 === "string" &&
    SHA256_HEX_RE.test(value.sha256) &&
    typeof value.dataB64 === "string"
  );
}

/**
 * Splits a serialized notebook wire payload into `<= maxFrameBytes` (default 512 KiB) frames so
 * every NATS publish fits comfortably below NATS's 1 MiB `max_payload`. Payloads exceeding
 * `maxMessageBytes` (default 16 MiB) are rejected cleanly with a truncation notice.
 */
export function encodeNotebookFrames(
  payload: Uint8Array | string,
  opts?: EncodeNotebookFramesOptions,
): EncodeNotebookFramesResult {
  const bytes = typeof payload === "string" ? enc.encode(payload) : payload;
  const maxMessageBytes = Math.max(
    1,
    Math.floor(opts?.maxMessageBytes ?? NOTEBOOK_MAX_MESSAGE_BYTES),
  );
  if (bytes.byteLength > maxMessageBytes) {
    return {
      ok: false,
      reason: "exceeds_max_message_bytes",
      totalBytes: bytes.byteLength,
      limitBytes: maxMessageBytes,
      notice: NOTEBOOK_TRUNCATION_NOTICE,
    };
  }
  const maxFrameBytes = Math.max(
    1024,
    Math.floor(opts?.maxFrameBytes ?? NOTEBOOK_MAX_NATS_FRAME_BYTES),
  );
  if (bytes.byteLength <= maxFrameBytes) {
    return { ok: true, chunked: false, frames: [bytes], totalBytes: bytes.byteLength };
  }

  // Base64 expands 3 bytes -> 4 bytes; keep each serialized chunk JSON strictly <= maxFrameBytes.
  const maxB64Chars = Math.max(4, maxFrameBytes - CHUNK_ENVELOPE_OVERHEAD_BYTES);
  const rawSliceBytes = Math.max(3, Math.floor(maxB64Chars / 4) * 3);
  const total = Math.ceil(bytes.byteLength / rawSliceBytes);
  const transferId = opts?.transferId?.trim() || randomUUID();
  const digest = sha256Hex(bytes);
  const frames: Uint8Array[] = [];

  for (let index = 0; index < total; index += 1) {
    const start = index * rawSliceBytes;
    const end = Math.min(bytes.byteLength, start + rawSliceBytes);
    const slice = Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start);
    const frame: NotebookChunkFrame = {
      v: 1,
      kind: "chunk",
      transferId,
      index,
      total,
      sha256: digest,
      dataB64: slice.toString("base64"),
    };
    frames.push(enc.encode(JSON.stringify(frame)));
  }

  return { ok: true, chunked: true, frames, totalBytes: bytes.byteLength };
}

type PendingTransfer = {
  key: string;
  sessionKey: string;
  transferId: string;
  total: number;
  sha256: string;
  createdAt: number;
  updatedAt: number;
  receivedBytes: number;
  chunks: Map<number, Buffer>;
};

export function createNotebookChunkReassembler(
  opts?: NotebookChunkReassemblerOptions,
): NotebookChunkReassembler {
  const maxMessageBytes = Math.max(
    1,
    Math.floor(opts?.maxMessageBytes ?? NOTEBOOK_MAX_MESSAGE_BYTES),
  );
  const maxSessionBytes = Math.max(
    maxMessageBytes,
    Math.floor(opts?.maxSessionBytes ?? NOTEBOOK_MAX_SESSION_BUFFER_BYTES),
  );
  const ttlMs = Math.max(1, Math.floor(opts?.ttlMs ?? NOTEBOOK_CHUNK_TTL_MS));
  const now = opts?.now ?? Date.now;

  const transfers = new Map<string, PendingTransfer>();
  const sessionBytes = new Map<string, number>();

  const removeTransfer = (entry: PendingTransfer) => {
    transfers.delete(entry.key);
    const cur = sessionBytes.get(entry.sessionKey) ?? 0;
    const next = Math.max(0, cur - entry.receivedBytes);
    if (next === 0) sessionBytes.delete(entry.sessionKey);
    else sessionBytes.set(entry.sessionKey, next);
  };

  const evictExpired = (nowMs = now()): number => {
    let evicted = 0;
    for (const entry of [...transfers.values()]) {
      if (nowMs - entry.updatedAt >= ttlMs) {
        removeTransfer(entry);
        evicted += 1;
      }
    }
    return evicted;
  };

  const clearSession = (sessionKey: string) => {
    for (const entry of [...transfers.values()]) {
      if (entry.sessionKey === sessionKey) {
        removeTransfer(entry);
      }
    }
    sessionBytes.delete(sessionKey);
  };

  const push = (frameBytes: Uint8Array, sessionKey = "default"): ReassemblePushResult => {
    const nowMs = now();
    evictExpired(nowMs);

    if (frameBytes.byteLength > maxMessageBytes) {
      return { status: "dropped", reason: "exceeds_max_message_bytes" };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(dec.decode(frameBytes));
    } catch {
      return { status: "complete", payload: frameBytes, chunked: false };
    }

    if (!isObjectRecord(parsed) || parsed.kind !== "chunk") {
      return { status: "complete", payload: frameBytes, chunked: false };
    }

    if (!isNotebookChunkFrame(parsed)) {
      return { status: "dropped", reason: "invalid_chunk" };
    }

    const { transferId, index, total, dataB64 } = parsed;
    const sha256 = parsed.sha256.toLowerCase();
    const maxChunks = Math.max(
      NOTEBOOK_MAX_CHUNKS_PER_MESSAGE,
      Math.ceil(maxMessageBytes / 256) + 1,
    );
    if (total < 1 || total > maxChunks || index < 0 || index >= total) {
      return { status: "dropped", reason: "invalid_chunk", transferId };
    }

    const chunkBuf = Buffer.from(dataB64, "base64");
    const key = `${sessionKey}\0${transferId}`;
    let entry = transfers.get(key);

    if (entry) {
      if (entry.total !== total || entry.sha256 !== sha256) {
        removeTransfer(entry);
        return { status: "dropped", reason: "chunk_metadata_mismatch", transferId };
      }
      if (entry.chunks.has(index)) {
        entry.updatedAt = nowMs;
        return { status: "pending", transferId, received: entry.chunks.size, total: entry.total };
      }
    } else {
      entry = {
        key,
        sessionKey,
        transferId,
        total,
        sha256,
        createdAt: nowMs,
        updatedAt: nowMs,
        receivedBytes: 0,
        chunks: new Map(),
      };
      transfers.set(key, entry);
    }

    const nextEntryBytes = entry.receivedBytes + chunkBuf.byteLength;
    if (nextEntryBytes > maxMessageBytes) {
      removeTransfer(entry);
      return { status: "dropped", reason: "exceeds_max_message_bytes", transferId };
    }

    const curSessionBytes = sessionBytes.get(sessionKey) ?? 0;
    if (curSessionBytes + chunkBuf.byteLength > maxSessionBytes) {
      removeTransfer(entry);
      return { status: "dropped", reason: "exceeds_session_buffer_bytes", transferId };
    }

    entry.chunks.set(index, chunkBuf);
    entry.receivedBytes = nextEntryBytes;
    entry.updatedAt = nowMs;
    sessionBytes.set(sessionKey, curSessionBytes + chunkBuf.byteLength);

    if (entry.chunks.size < entry.total) {
      return { status: "pending", transferId, received: entry.chunks.size, total: entry.total };
    }

    const ordered: Buffer[] = [];
    for (let i = 0; i < entry.total; i += 1) {
      const part = entry.chunks.get(i);
      if (!part) {
        removeTransfer(entry);
        return { status: "dropped", reason: "invalid_chunk", transferId };
      }
      ordered.push(part);
    }
    removeTransfer(entry);

    const assembled = Buffer.concat(ordered);
    if (assembled.byteLength > maxMessageBytes) {
      return { status: "dropped", reason: "exceeds_max_message_bytes", transferId };
    }
    if (sha256Hex(assembled) !== sha256) {
      return { status: "dropped", reason: "sha256_mismatch", transferId };
    }

    return {
      status: "complete",
      payload: new Uint8Array(assembled.buffer, assembled.byteOffset, assembled.byteLength),
      chunked: true,
    };
  };

  const stats = () => {
    let bufferedBytes = 0;
    for (const b of sessionBytes.values()) bufferedBytes += b;
    return { pendingTransfers: transfers.size, bufferedBytes };
  };

  return { push, evictExpired, clearSession, stats };
}
