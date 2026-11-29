import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import * as P from "./parsers.ts";

type Lim = { maxChars?: number; maxBytes?: number; maxPages?: number; timeoutMs?: number };
export type WorkerRequest = Readonly<{
  path: string;
  mime?: string;
  limits?: Readonly<Lim>;
  preferPdftotext?: boolean;
  allowedRoots?: readonly string[];
}>;

const [MAX_STDIN_BYTES, CHUNK_BYTES, MAX_SYMLINK_HOPS] = [64 * 1024, 64 * 1024, 40];
const TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const valErr = (m: string) => new ThermiteError("VALIDATION_ERROR", m);
const forbErr = (m: string) => new ThermiteError("FORBIDDEN", m);

const isWithin = (target: string, root: string): boolean => {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

const safeReal = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

function mapFsErr(e: unknown, rawPath: string): ThermiteError {
  if (isThermiteError(e)) return e;
  const code = e instanceof Error && "code" in e ? String(e.code) : "";
  if (code === "ENOENT") return new ThermiteError("NOT_FOUND", `File not found: ${rawPath}`);
  if (code === "ELOOP") return forbErr(`Symlink not permitted on open: ${rawPath}`);
  return valErr(`Cannot access file: ${e instanceof Error ? e.message : String(e)}`);
}

function resolveConfinedPath(
  rawPath: string,
  roots: readonly { lex: string; real: string }[],
): string {
  if (TRAVERSAL_RE.test(rawPath)) throw forbErr("Path traversal is not allowed");
  const findRoot = (p: string) => roots.find((r) => isWithin(p, r.real) || isWithin(p, r.lex));
  let cur = path.resolve(rawPath);
  for (let hops = 0; ; ) {
    const matched = findRoot(cur);
    if (!matched) throw forbErr("Path is outside allowedRoots");
    const baseRoot = isWithin(cur, matched.real) ? matched.real : matched.lex;
    const rel = path.relative(baseRoot, cur);
    const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
    let walk = matched.real;
    let jumped = false;
    for (let i = 0; i < parts.length; i++) {
      const next = path.join(walk, parts[i] ?? "");
      let st: fs.Stats;
      try {
        st = fs.lstatSync(next);
      } catch (e) {
        throw mapFsErr(e, rawPath);
      }
      if (st.isSymbolicLink()) {
        if (++hops > MAX_SYMLINK_HOPS) throw forbErr("Too many symlink hops");
        let linkTarget: string;
        try {
          linkTarget = fs.readlinkSync(next);
        } catch (e) {
          throw mapFsErr(e, rawPath);
        }
        cur = path.resolve(walk, linkTarget, ...parts.slice(i + 1));
        if (!findRoot(cur)) throw forbErr("Symlink target escapes allowedRoots");
        jumped = true;
        break;
      }
      walk = next;
    }
    if (!jumped) {
      let finalReal: string;
      try {
        finalReal = fs.realpathSync(walk);
      } catch (e) {
        throw mapFsErr(e, rawPath);
      }
      if (!roots.some((r) => isWithin(finalReal, r.real)))
        throw forbErr("Resolved path escapes allowedRoots");
      return finalReal;
    }
  }
}

export function resolveSafeFilePath(
  rawPath: string,
  maxBytes: number,
  allowedRoots?: readonly string[],
): { realPath: string; size: number } {
  if (!rawPath || rawPath.includes("\0")) throw valErr("Invalid file path");
  if (!Number.isFinite(maxBytes) || maxBytes < 1) throw valErr(`Invalid maxBytes: ${maxBytes}`);
  let realPath: string;
  if (allowedRoots !== undefined) {
    if (!allowedRoots.length) throw forbErr("No allowedRoots configured");
    const roots = allowedRoots.map((r) => {
      if (!r || r.includes("\0")) throw valErr("Invalid allowedRoots entry");
      return { lex: path.resolve(r), real: safeReal(r) };
    });
    realPath = resolveConfinedPath(rawPath, roots);
  } else {
    try {
      realPath = fs.realpathSync(rawPath);
    } catch (e) {
      throw mapFsErr(e, rawPath);
    }
  }
  const st = fs.statSync(realPath);
  if (!st.isFile()) throw valErr("Extraction target must be a regular file");
  if (st.size > maxBytes) throw valErr(`File size ${st.size} exceeds maxBytes limit ${maxBytes}`);
  return { realPath, size: st.size };
}

function readBoundedFile(realPath: string, maxBytes: number): Buffer {
  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(realPath, openFlags);
  } catch (e) {
    throw mapFsErr(e, realPath);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw valErr("Extraction target must be a regular file");
    if (st.size > maxBytes) throw valErr(`File size ${st.size} exceeds maxBytes limit ${maxBytes}`);
    const [chunks, scratch] = [
      [] as Buffer[],
      Buffer.allocUnsafe(Math.min(CHUNK_BYTES, maxBytes + 1)),
    ];
    for (let total = 0; ; ) {
      const n = fs.readSync(fd, scratch, 0, scratch.length, null);
      if (n === 0) return Buffer.concat(chunks, total);
      total += n;
      if (total > maxBytes) throw valErr(`File exceeds maxBytes limit ${maxBytes}`);
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
  } finally {
    fs.closeSync(fd);
  }
}

function tryPdftotext(
  buf: Buffer,
  maxPages: number,
  maxChars: number,
  timeoutMs: number,
): Promise<P.ParsedDocument | null> {
  const cap = Math.min(Math.max(maxChars * 4 + 65_536, 256 * 1024), 16 * 1024 * 1024);
  return new Promise((res) => {
    const child = spawn("pdftotext", ["-enc", "UTF-8", "-l", String(maxPages), "-", "-"], {
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const parts: Buffer[] = [];
    let [kept, overflow, settled] = [0, false, false];
    const done = (v: P.ParsedDocument | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(tmr);
      res(v);
    };
    const tmr = setTimeout(() => {
      child.kill("SIGKILL");
      done(null);
    }, timeoutMs);
    child.stdout.on("data", (b: Buffer) => {
      if (kept >= cap) {
        overflow = true;
        child.kill("SIGKILL");
        return;
      }
      const sl = b.subarray(0, cap - kept);
      kept += sl.byteLength;
      parts.push(sl);
    });
    child.stdin.on("error", () => {});
    child.on("error", () => done(null));
    child.on("close", (code) => {
      if (code !== 0 && !overflow) return done(null);
      const segs = Buffer.concat(parts, kept).toString("utf8").replaceAll("\0", "").split("\f");
      if (segs.length > 1 && segs.at(-1)?.trim() === "") segs.pop();
      const norm = segs
        .map((s) => s.replace(/\r\n?/g, "\n").trim())
        .filter(Boolean)
        .join("\n\n");
      const text = P.truncateChars(norm, maxChars);
      const note =
        overflow || text.length < norm.length ? `truncated to ${maxChars} chars` : undefined;
      done({ text, pages: segs.length, ...(note ? { note } : {}) });
    });
    child.stdin.end(buf);
  });
}

export async function runWorkerRequest(req: WorkerRequest): Promise<P.ParsedDocument> {
  const maxBytes = req.limits?.maxBytes ?? P.DEFAULT_MAX_BYTES;
  const maxPages = req.limits?.maxPages ?? P.DEFAULT_MAX_PAGES;
  const maxChars = req.limits?.maxChars ?? P.DEFAULT_MAX_CHARS;
  const timeoutMs = req.limits?.timeoutMs ?? P.DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(maxPages) || maxPages < 1) throw valErr(`Invalid maxPages: ${maxPages}`);
  if (!Number.isFinite(maxChars) || maxChars < 1) throw valErr(`Invalid maxChars: ${maxChars}`);
  const { realPath } = resolveSafeFilePath(req.path, maxBytes, req.allowedRoots);
  const buf = readBoundedFile(realPath, maxBytes);
  const mime =
    P.normalizeMime(req.mime) ?? P.inferMimeFromPath(req.path) ?? P.sniffMimeFromBuffer(buf);
  if (!mime) throw valErr("Unsupported or corrupt document format");
  const maxUncompressedBytes = Math.min(maxBytes * 4, P.MAX_UNCOMPRESSED_BYTES);
  if (mime === "text/html" || mime === "application/xhtml+xml")
    return P.extractHtmlToMarkdown(buf, { maxChars });
  if (mime === P.SUPPORTED_INGEST_MIMES[3])
    return P.extractDocxToMarkdown(buf, { maxChars, maxUncompressedBytes });
  if (buf.subarray(0, 1024).indexOf("%PDF-") < 0) throw valErr("Invalid PDF: missing %PDF- header");
  if (req.preferPdftotext !== false) {
    const ext = await tryPdftotext(buf, maxPages, maxChars, timeoutMs);
    if (ext) return ext;
  }
  return P.extractPdfBuiltin(buf, { maxChars, maxPages, maxUncompressedBytes });
}

async function main(): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const c of process.stdin) {
      const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
      total += b.byteLength;
      if (total > MAX_STDIN_BYTES) throw valErr("Worker stdin exceeded limit");
      chunks.push(b);
    }
    const rawReq: unknown = JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
    if (!rawReq || typeof rawReq !== "object" || typeof (rawReq as WorkerRequest).path !== "string")
      throw valErr("Invalid worker request payload");
    process.stdout.write(JSON.stringify(await runWorkerRequest(rawReq as WorkerRequest)));
  } catch (err) {
    const code = isThermiteError(err) ? err.code : "INTERNAL";
    process.stderr.write(
      JSON.stringify({ code, message: err instanceof Error ? err.message : String(err) }),
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && safeReal(process.argv[1]) === safeReal(fileURLToPath(import.meta.url)))
  void main();
