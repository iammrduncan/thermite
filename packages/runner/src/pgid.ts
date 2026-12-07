import { spawn } from "node:child_process";
import type { ZoneExecResult } from "@thermite/core/plugin";

type S = "stdout" | "stderr";
type Env = Readonly<Record<string, string | undefined>>;
type O1 = { cwd?: string; env?: Env; timeoutMs?: number; killGraceMs?: number };
type O2 = {
  signal?: AbortSignal;
  maxOutputBytes?: number;
  headOutputBytes?: number;
  stdin?: string | Uint8Array;
  onChunk?: (c: ExecChunk) => void;
};
export type ExecChunk = Readonly<{ stream: S; data: string; atMs: number }>;
export type PgidExecOptions = Readonly<O1 & O2>;
export type PgidExecResult = ZoneExecResult & Readonly<{ timedOut: boolean; cancelled: boolean }>;
export const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
export const DEFAULT_HEAD_OUTPUT_BYTES = 32 * 1024;
const POSIX = process.platform !== "win32";
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const sigGrp = (pid: number, sig: NodeJS.Signals | 0): boolean => {
  for (const t of POSIX ? [-pid, pid] : [pid])
    try {
      process.kill(t, sig);
      return true;
    } catch (e) {
      const c = e instanceof Error && "code" in e ? e.code : undefined;
      if (c === "ESRCH" || (c === "EPERM" && t > 0)) return false;
      if (c !== "EPERM") throw e;
    }
  return false;
};

function trimUtf8End(buf: Buffer): Buffer {
  if (buf.byteLength === 0) return buf;
  let i = buf.byteLength - 1;
  const minIdx = Math.max(0, buf.byteLength - 4);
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
  return buf.byteLength - i < seqLen ? buf.subarray(0, i) : buf;
}

function trimUtf8Start(buf: Buffer): Buffer {
  let i = 0;
  const lim = Math.min(3, buf.byteLength);
  while (i < lim && ((buf[i] ?? 0) & 0xc0) === 0x80) i += 1;
  return i > 0 ? buf.subarray(i) : buf;
}

function formatOmissionMarker(omittedBytes: number): Buffer {
  return Buffer.from(`\n… ${omittedBytes} bytes omitted …\n`, "utf8");
}

/**
 * Bounded newline-aligned head + tail ring buffer for child stdout/stderr capture.
 * Defaults to 256 KiB total (32 KiB head + 224 KiB tail) with O(maxBytes) memory.
 */
export function createHeadTailBuffer(maxBytes = DEFAULT_MAX_OUTPUT_BYTES, headBytesOpt?: number) {
  const max = Number.isFinite(maxBytes)
    ? Math.max(0, Math.floor(maxBytes))
    : DEFAULT_MAX_OUTPUT_BYTES;
  const defaultHead =
    max === DEFAULT_MAX_OUTPUT_BYTES ? DEFAULT_HEAD_OUTPUT_BYTES : Math.floor(max / 8);
  const headCap =
    headBytesOpt !== undefined && Number.isFinite(headBytesOpt)
      ? Math.max(0, Math.min(max, Math.floor(headBytesOpt)))
      : defaultHead;
  const tailCap = Math.max(0, max - headCap);
  // Reserve 1 lookbehind byte before the tail window to detect whether tail starts on a newline boundary.
  const ringCap = tailCap > 0 ? tailCap + 1 : 0;

  let totalBytes = 0;
  const headParts: Buffer[] = [];
  let headBytes = 0;
  let ring: Buffer | null = null;
  let ringWrite = 0;
  let ringLen = 0;

  const push = (chunk: Buffer): void => {
    if (chunk.byteLength === 0 || max === 0) return;
    totalBytes += chunk.byteLength;
    let off = 0;
    if (headBytes < headCap) {
      const take = Math.min(chunk.byteLength, headCap - headBytes);
      headParts.push(take === chunk.byteLength ? chunk : chunk.subarray(0, take));
      headBytes += take;
      off = take;
    }
    if (off < chunk.byteLength && ringCap > 0) {
      const slice = off === 0 ? chunk : chunk.subarray(off);
      if (!ring) ring = Buffer.allocUnsafe(ringCap);
      const len = slice.byteLength;
      if (len >= ringCap) {
        slice.copy(ring, 0, len - ringCap, len);
        ringWrite = 0;
        ringLen = ringCap;
      } else {
        const first = Math.min(len, ringCap - ringWrite);
        slice.copy(ring, ringWrite, 0, first);
        if (first < len) slice.copy(ring, 0, first, len);
        ringWrite = (ringWrite + len) % ringCap;
        ringLen = Math.min(ringCap, ringLen + len);
      }
    }
  };

  const finish = (): string => {
    if (totalBytes === 0 || max === 0) return "";
    let linearTail: Buffer = Buffer.alloc(0);
    if (ring && ringLen > 0) {
      if (ringLen < ringCap) linearTail = ring.subarray(0, ringLen);
      else if (ringWrite === 0) linearTail = ring;
      else linearTail = Buffer.concat([ring.subarray(ringWrite), ring.subarray(0, ringWrite)]);
    }
    if (totalBytes <= max) {
      const all = linearTail.byteLength > 0 ? [...headParts, linearTail] : headParts;
      return Buffer.concat(all).toString("utf8");
    }

    const rawHead =
      headParts.length === 1 ? (headParts[0] ?? Buffer.alloc(0)) : Buffer.concat(headParts);
    let lookbehindByte = -1;
    let rawTail = linearTail;
    if (tailCap > 0 && linearTail.byteLength === ringCap) {
      lookbehindByte = linearTail[0] ?? -1;
      rawTail = linearTail.subarray(1);
    }

    let headBuf = rawHead;
    let headConsumed = rawHead.byteLength;
    if (rawHead.byteLength > 0) {
      const lastNl = rawHead.lastIndexOf(0x0a);
      if (lastNl > 0) {
        const stripCr = rawHead[lastNl - 1] === 0x0d ? 1 : 0;
        headBuf = rawHead.subarray(0, lastNl - stripCr);
        headConsumed = lastNl + 1;
      } else {
        headBuf = trimUtf8End(rawHead);
        headConsumed = headBuf.byteLength;
      }
    }

    let tailBuf = rawTail;
    if (rawTail.byteLength > 0) {
      if (lookbehindByte !== 0x0a) {
        const firstNl = rawTail.indexOf(0x0a);
        if (firstNl >= 0 && firstNl < rawTail.byteLength - 1) {
          tailBuf = rawTail.subarray(firstNl + 1);
        } else {
          tailBuf = trimUtf8Start(rawTail);
        }
      } else {
        tailBuf = trimUtf8Start(rawTail);
      }
    }

    let omitted = Math.max(1, totalBytes - headConsumed - tailBuf.byteLength);
    let marker = formatOmissionMarker(omitted);
    if (marker.byteLength >= max) {
      const src =
        linearTail.byteLength >= max ? linearTail : rawTail.byteLength > 0 ? rawTail : rawHead;
      const fallback = trimUtf8Start(src.subarray(Math.max(0, src.byteLength - max)));
      return fallback.toString("utf8");
    }

    for (let iter = 0; iter < 4; iter += 1) {
      const totalOut = headBuf.byteLength + marker.byteLength + tailBuf.byteLength;
      if (totalOut <= max) break;
      const overflow = totalOut - max;
      if (tailBuf.byteLength > 0) {
        const drop = Math.min(tailBuf.byteLength, overflow);
        let nextTail = tailBuf.subarray(drop);
        const nl = nextTail.indexOf(0x0a);
        if (nl >= 0 && nl < nextTail.byteLength - 1) {
          nextTail = nextTail.subarray(nl + 1);
        } else {
          nextTail = trimUtf8Start(nextTail);
        }
        tailBuf = nextTail;
      } else if (headBuf.byteLength > 0) {
        const keep = Math.max(0, max - marker.byteLength);
        let nextHead = trimUtf8End(headBuf.subarray(0, keep));
        const nl = nextHead.lastIndexOf(0x0a);
        if (nl > 0) {
          const stripCr = nextHead[nl - 1] === 0x0d ? 1 : 0;
          nextHead = nextHead.subarray(0, nl - stripCr);
          headConsumed = nl + 1;
        } else {
          headConsumed = nextHead.byteLength;
        }
        headBuf = nextHead;
      }
      omitted = Math.max(1, totalBytes - headConsumed - tailBuf.byteLength);
      marker = formatOmissionMarker(omitted);
    }

    return Buffer.concat([headBuf, marker, tailBuf]).toString("utf8");
  };

  return { push, finish };
}

const pipe = (
  s: NodeJS.ReadableStream,
  stream: S,
  max: number,
  headMax?: number,
  cb?: (c: ExecChunk) => void,
) => {
  const dec = new TextDecoder("utf-8");
  const buf = createHeadTailBuffer(max, headMax);
  const emit = (data: string) => data && cb?.({ stream, data, atMs: Date.now() });
  s.on("data", (b: Buffer) => {
    emit(dec.decode(b, { stream: true }));
    buf.push(b);
  });
  return () => {
    emit(dec.decode());
    return buf.finish();
  };
};
export function spawnInProcessGroup(argv: readonly string[], opts?: PgidExecOptions) {
  const [cmd, ...args] = argv;
  if (!cmd) return Promise.reject(new Error("spawnInProcessGroup requires a command"));
  if (opts?.signal?.aborted) {
    const r = { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "" };
    return Promise.resolve<PgidExecResult>({
      ...r,
      killedFor: "cancelled",
      timedOut: false,
      cancelled: true,
    });
  }
  const [max, grace] = [opts?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES, opts?.killGraceMs ?? 250];
  return new Promise<PgidExecResult>((resolve, reject) => {
    const so = { cwd: opts?.cwd, env: opts?.env, detached: POSIX };
    const hasStdin = opts?.stdin !== undefined;
    const child = hasStdin
      ? spawn(cmd, args, { ...so, stdio: ["pipe", "pipe", "pipe"] })
      : spawn(cmd, args, { ...so, stdio: ["ignore", "pipe", "pipe"] });
    if (hasStdin && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(opts.stdin);
    }
    const out = pipe(child.stdout, "stdout", max, opts?.headOutputBytes, opts?.onChunk);
    const err = pipe(child.stderr, "stderr", max, opts?.headOutputBytes, opts?.onChunk);
    let [done, graceUntil] = [false, 0];
    let killedFor: "timeout" | "cancelled" | undefined;
    let [tmr, gTmr]: (ReturnType<typeof setTimeout> | undefined)[] = [undefined, undefined];
    const stop = (reason: "timeout" | "cancelled") => {
      if (killedFor) return;
      [killedFor, graceUntil] = [reason, Date.now() + grace];
      if (child.pid && sigGrp(child.pid, "SIGTERM"))
        gTmr = setTimeout(() => child.pid && sigGrp(child.pid, "SIGKILL"), grace);
    };
    const onAbort = () => stop("cancelled");
    opts?.signal?.addEventListener("abort", onAbort, { once: true });
    if ((opts?.timeoutMs ?? 0) > 0) tmr = setTimeout(() => stop("timeout"), opts?.timeoutMs);
    const claim = () => {
      if (done) return false;
      done = true;
      clearTimeout(tmr);
      opts?.signal?.removeEventListener("abort", onAbort);
      return true;
    };
    child.on("error", (e) => {
      if (!claim()) return;
      clearTimeout(gTmr);
      reject(e);
    });
    child.on("close", (exitCode, signal) => {
      if (!claim()) return;
      void (async () => {
        if (killedFor && child.pid && POSIX) {
          while (Date.now() < graceUntil && sigGrp(child.pid, 0)) await wait(15);
          if (sigGrp(child.pid, 0)) sigGrp(child.pid, "SIGKILL");
          for (const e = Date.now() + 250; Date.now() < e && sigGrp(child.pid, 0); ) await wait(10);
        }
        clearTimeout(gTmr);
        const f = { timedOut: killedFor === "timeout", cancelled: killedFor === "cancelled" };
        const b = { exitCode, signal, stdout: out(), stderr: err(), ...f };
        return killedFor ? { ...b, killedFor } : b;
      })().then(resolve, reject);
    });
  });
}
