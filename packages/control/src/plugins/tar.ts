import { constants as fsConstants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";

export const MAX_TAR_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
export const MAX_TAR_ENTRIES = 500;
export const MAX_TAR_PATH_LENGTH = 512;
export const MAX_TAR_PATH_DEPTH = 32;

const TAR_BLOCK_BYTES = 512;
const STREAM_CHUNK_BYTES = 16 * 1024;
const OCTAL_RE = /^[0-7]*$/;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/;

export const ALLOWED_TAR_TYPEFLAGS: ReadonlySet<string> = new Set(["0", "\0", "5"]);

export type ExtractSafeTarGzOptions = Readonly<{
  maxUncompressedBytes?: number;
  maxEntries?: number;
  maxPathLength?: number;
  maxPathDepth?: number;
}>;

export type ExtractSafeTarGzResult = Readonly<{
  entries: readonly string[];
  fileCount: number;
  dirCount: number;
  totalBytes: number;
}>;

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });

function bad(message: string): ThermiteError {
  return new ThermiteError("VALIDATION_ERROR", message);
}

function errCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err && typeof err.code === "string"
    ? err.code
    : undefined;
}

function isAllZero(buf: Uint8Array, start = 0, end = buf.byteLength): boolean {
  for (let i = start; i < end; i += 1) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function readHeaderString(
  header: Uint8Array,
  start: number,
  length: number,
  label: string,
): string {
  const end = start + length;
  let nulIdx = -1;
  for (let i = start; i < end; i += 1) {
    if (header[i] === 0) {
      nulIdx = i;
      break;
    }
  }
  const strEnd = nulIdx === -1 ? end : nulIdx;
  if (nulIdx !== -1) {
    for (let i = nulIdx + 1; i < end; i += 1) {
      if (header[i] !== 0) {
        throw bad(`Tar header ${label} contains embedded NUL bytes.`);
      }
    }
  }
  let decoded: string;
  try {
    decoded = utf8Fatal.decode(header.subarray(start, strEnd));
  } catch {
    throw bad(`Tar header ${label} is not valid UTF-8.`);
  }
  if (decoded.includes("\0") || hasControlChars(decoded)) {
    throw bad(`Tar header ${label} contains disallowed control or NUL characters.`);
  }
  return decoded;
}

function parseOctalField(header: Uint8Array, start: number, length: number, label: string): number {
  if (((header[start] ?? 0) & 0x80) !== 0) {
    throw bad(`Tar header ${label} uses unsupported binary/base-256 encoding.`);
  }
  const raw = Buffer.from(header.subarray(start, start + length))
    .toString("ascii")
    .replace(/\0.*$/, "")
    .trim();
  if (!raw) return 0;
  if (!OCTAL_RE.test(raw)) {
    throw bad(`Tar header ${label} is not a valid octal integer.`);
  }
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw bad(`Tar header ${label} overflows safe integer range.`);
  }
  return parsed;
}

function verifyHeaderChecksum(header: Uint8Array): void {
  const expected = parseOctalField(header, 148, 8, "checksum");
  let actual = 0;
  for (let i = 0; i < TAR_BLOCK_BYTES; i += 1) {
    actual += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
  }
  if (actual !== expected) {
    throw bad(`Invalid tar header checksum (expected ${expected}, computed ${actual}).`);
  }
}

function describeDisallowedTypeflag(typeflag: string): string {
  switch (typeflag) {
    case "1":
      return 'hardlink ("1")';
    case "2":
      return 'symlink ("2")';
    case "3":
      return 'character device ("3")';
    case "4":
      return 'block device ("4")';
    case "6":
      return 'FIFO ("6")';
    case "x":
      return 'PAX extended header ("x")';
    case "g":
      return 'PAX global header ("g")';
    case "L":
      return 'GNU longname ("L")';
    case "K":
      return 'GNU longlink ("K")';
    default:
      return `typeflag (0x${typeflag.charCodeAt(0).toString(16).padStart(2, "0")})`;
  }
}

export function normalizeSafeTarEntryPath(
  rawPath: string,
  isDir: boolean,
  maxPathLength = MAX_TAR_PATH_LENGTH,
  maxPathDepth = MAX_TAR_PATH_DEPTH,
): string {
  if (!rawPath) throw bad("Tar entry path is empty.");
  if (rawPath.includes("\0") || hasControlChars(rawPath)) {
    throw bad(`Tar entry path "${rawPath}" contains NUL or control characters.`);
  }
  if (rawPath.includes("\\")) {
    throw bad(`Tar entry path "${rawPath}" contains disallowed backslash separator.`);
  }
  if (DRIVE_PREFIX_RE.test(rawPath)) {
    throw bad(`Tar entry path "${rawPath}" contains a Windows drive prefix.`);
  }
  if (rawPath.startsWith("/")) {
    throw bad(`Tar entry path "${rawPath}" must not be absolute.`);
  }
  if (!isDir && rawPath.endsWith("/")) {
    throw bad(`Regular file tar entry "${rawPath}" must not end with "/".`);
  }

  const trimmed = isDir ? rawPath.replace(/\/+$/, "") : rawPath;
  if (trimmed === "" || trimmed === ".") {
    if (isDir) return "";
    throw bad(`Invalid regular file tar entry path "${rawPath}".`);
  }

  const rawSegments = trimmed.split("/");
  let startIdx = 0;
  while (startIdx < rawSegments.length && rawSegments[startIdx] === ".") {
    startIdx += 1;
  }
  const segments = rawSegments.slice(startIdx);
  if (segments.length === 0) {
    if (isDir) return "";
    throw bad(`Invalid regular file tar entry path "${rawPath}".`);
  }
  if (segments.length > maxPathDepth) {
    throw bad(`Tar entry path "${rawPath}" exceeds maximum depth (${maxPathDepth}).`);
  }

  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw bad(`Tar entry path "${rawPath}" contains disallowed segment "${seg || "/"}".`);
    }
    if (DRIVE_PREFIX_RE.test(seg)) {
      throw bad(`Tar entry path "${rawPath}" contains a Windows drive prefix.`);
    }
  }

  const normalized = segments.join("/");
  if (normalized.length > maxPathLength) {
    throw bad(`Tar entry path exceeds maximum length (${maxPathLength}).`);
  }
  return normalized;
}

async function assertRealDirectory(dirPath: string, label: string): Promise<void> {
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(dirPath);
  } catch (err) {
    throw bad(`${label} is unavailable (${errCode(err) ?? "missing"}).`);
  }
  if (st.isSymbolicLink()) {
    throw bad(`Refusing symlinked ${label}.`);
  }
  if (!st.isDirectory()) {
    throw bad(`${label} must be a directory.`);
  }
}

async function ensureSafeSubdir(destAbs: string, segments: readonly string[]): Promise<string> {
  let cur = destAbs;
  for (const seg of segments) {
    cur = resolve(cur, seg);
    if (!cur.startsWith(`${destAbs}${sep}`)) {
      throw bad(`Tar entry path escapes staging directory.`);
    }
    const existing = await lstat(cur).catch((err) => {
      if (errCode(err) === "ENOENT") return null;
      throw err;
    });
    if (existing) {
      if (existing.isSymbolicLink()) {
        throw bad(`Refusing to traverse symlink inside staging directory ("${seg}").`);
      }
      if (!existing.isDirectory()) {
        throw bad(`Archive path conflict: "${seg}" is not a directory.`);
      }
      continue;
    }
    await mkdir(cur, { mode: 0o755 });
    const created = await lstat(cur);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw bad(`Refusing non-directory or symlink created at "${seg}".`);
    }
  }
  return cur;
}

function* sliceBytes(bytes: Uint8Array, chunkSize: number): Generator<Buffer> {
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, bytes.byteLength);
    yield Buffer.from(bytes.buffer, bytes.byteOffset + offset, end - offset);
  }
}

/**
 * Streams gzipped POSIX/USTAR tar bytes through `node:zlib` `createGunzip` with a strict
 * uncompressed size ceiling (`<= 50 MiB`), entry count ceiling (`<= 500`), strict typeflag
 * allowlist (`"0"`, `"\0"`, `"5"` only), path traversal/NUL/drive-prefix checks, and per-path
 * `lstat` no-symlink checks into `destDir`.
 */
export async function extractSafeTarGz(
  gzipBytes: Uint8Array,
  destDir: string,
  opts: ExtractSafeTarGzOptions = {},
): Promise<ExtractSafeTarGzResult> {
  const maxUncompressedBytes =
    typeof opts.maxUncompressedBytes === "number" &&
    Number.isFinite(opts.maxUncompressedBytes) &&
    opts.maxUncompressedBytes > 0
      ? Math.trunc(opts.maxUncompressedBytes)
      : MAX_TAR_UNCOMPRESSED_BYTES;
  const maxEntries =
    typeof opts.maxEntries === "number" && Number.isFinite(opts.maxEntries) && opts.maxEntries > 0
      ? Math.trunc(opts.maxEntries)
      : MAX_TAR_ENTRIES;
  const maxPathLength = opts.maxPathLength ?? MAX_TAR_PATH_LENGTH;
  const maxPathDepth = opts.maxPathDepth ?? MAX_TAR_PATH_DEPTH;

  const destAbs = resolve(destDir);
  await assertRealDirectory(destAbs, "staging directory");

  if (gzipBytes.byteLength < 2 || gzipBytes[0] !== 0x1f || gzipBytes[1] !== 0x8b) {
    throw bad("Archive is not a valid gzip stream.");
  }

  const src = Readable.from(sliceBytes(gzipBytes, STREAM_CHUNK_BYTES));
  const gunzip = createGunzip({
    maxOutputLength: maxUncompressedBytes,
    chunkSize: STREAM_CHUNK_BYTES,
  });
  src.on("error", () => {});
  src.pipe(gunzip);

  const headerBuf = Buffer.alloc(TAR_BLOCK_BYTES);
  let headerPos = 0;
  let phase: "header" | "file" | "pad" | "eof" = "header";
  let zeroBlocks = 0;
  let remainingFileBytes = 0;
  let remainingPadBytes = 0;
  let currentFh: FileHandle | null = null;
  let totalDecompressedBytes = 0;
  let totalFileBytes = 0;
  let entryCount = 0;
  let fileCount = 0;
  let dirCount = 0;
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();
  const entries: string[] = [];

  try {
    for await (const rawChunk of gunzip) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
      totalDecompressedBytes += chunk.byteLength;
      if (totalDecompressedBytes > maxUncompressedBytes) {
        throw bad(
          `Decompressed archive exceeds maximum uncompressed size (${maxUncompressedBytes} bytes).`,
        );
      }

      let offset = 0;
      while (offset < chunk.byteLength) {
        if (phase === "eof") {
          if (!isAllZero(chunk, offset, chunk.byteLength)) {
            throw bad("Unexpected non-zero data after tar end-of-archive marker.");
          }
          offset = chunk.byteLength;
          break;
        }

        if (phase === "header") {
          const take = Math.min(TAR_BLOCK_BYTES - headerPos, chunk.byteLength - offset);
          chunk.copy(headerBuf, headerPos, offset, offset + take);
          headerPos += take;
          offset += take;
          if (headerPos < TAR_BLOCK_BYTES) break;
          headerPos = 0;

          if (isAllZero(headerBuf)) {
            zeroBlocks += 1;
            if (zeroBlocks >= 2) phase = "eof";
            continue;
          }
          if (zeroBlocks > 0) {
            throw bad("Unexpected tar header following end-of-archive zero block.");
          }

          verifyHeaderChecksum(headerBuf);

          const typeflag = String.fromCharCode(headerBuf[156] ?? 0);
          if (!ALLOWED_TAR_TYPEFLAGS.has(typeflag)) {
            throw bad(
              `Disallowed tar entry ${describeDisallowedTypeflag(typeflag)}; only regular files and directories are permitted.`,
            );
          }
          if (!isAllZero(headerBuf, 157, 257)) {
            throw bad("Disallowed non-empty tar linkname on regular file or directory entry.");
          }

          const isDir = typeflag === "5";
          const name = readHeaderString(headerBuf, 0, 100, "name");
          const prefix = readHeaderString(headerBuf, 345, 155, "prefix");
          const rawPath = prefix ? `${prefix}/${name}` : name;

          const size = parseOctalField(headerBuf, 124, 12, "size");
          if (isDir && size !== 0) {
            throw bad(`Directory tar entry "${rawPath}" must have zero size (got ${size}).`);
          }
          if (size > maxUncompressedBytes || totalFileBytes + size > maxUncompressedBytes) {
            throw bad(
              `Tar archive payload exceeds maximum uncompressed size (${maxUncompressedBytes} bytes).`,
            );
          }

          entryCount += 1;
          if (entryCount > maxEntries) {
            throw bad(`Tar archive exceeds maximum entry count (${maxEntries}).`);
          }

          const relPath = normalizeSafeTarEntryPath(rawPath, isDir, maxPathLength, maxPathDepth);
          if (isDir) {
            if (relPath) {
              if (seenFiles.has(relPath)) {
                throw bad(`Archive path conflict between file and directory "${relPath}".`);
              }
              await ensureSafeSubdir(destAbs, relPath.split("/"));
              if (!seenDirs.has(relPath)) {
                seenDirs.add(relPath);
                dirCount += 1;
                entries.push(`${relPath}/`);
              }
            }
            phase = "header";
            continue;
          }

          if (seenFiles.has(relPath) || seenDirs.has(relPath)) {
            throw bad(`Duplicate or conflicting tar archive entry "${relPath}".`);
          }
          const segments = relPath.split("/");
          const parentDir = await ensureSafeSubdir(destAbs, segments.slice(0, -1));
          const fileName = segments[segments.length - 1] ?? "";
          const targetPath = resolve(parentDir, fileName);
          if (!targetPath.startsWith(`${destAbs}${sep}`)) {
            throw bad(`Tar entry "${relPath}" escapes staging directory.`);
          }

          const existingTarget = await lstat(targetPath).catch((err) => {
            if (errCode(err) === "ENOENT") return null;
            throw err;
          });
          if (existingTarget) {
            if (existingTarget.isSymbolicLink()) {
              throw bad(`Refusing to write through symlink "${relPath}".`);
            }
            throw bad(`Archive target "${relPath}" already exists in staging directory.`);
          }

          const openFlags =
            fsConstants.O_WRONLY |
            fsConstants.O_CREAT |
            fsConstants.O_EXCL |
            (fsConstants.O_NOFOLLOW ?? 0);
          const fh = await open(targetPath, openFlags, 0o644);
          seenFiles.add(relPath);
          fileCount += 1;
          totalFileBytes += size;
          entries.push(relPath);

          if (size === 0) {
            await fh.close();
            phase = "header";
          } else {
            currentFh = fh;
            remainingFileBytes = size;
            remainingPadBytes = (TAR_BLOCK_BYTES - (size % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES;
            phase = "file";
          }
          continue;
        }

        if (phase === "file") {
          const take = Math.min(remainingFileBytes, chunk.byteLength - offset);
          if (!currentFh) {
            throw bad("Internal tar writer state error: missing open file handle.");
          }
          await currentFh.write(chunk, offset, take);
          offset += take;
          remainingFileBytes -= take;
          if (remainingFileBytes === 0) {
            const toClose = currentFh;
            currentFh = null;
            await toClose.close();
            phase = remainingPadBytes > 0 ? "pad" : "header";
          }
          continue;
        }

        if (phase === "pad") {
          const take = Math.min(remainingPadBytes, chunk.byteLength - offset);
          offset += take;
          remainingPadBytes -= take;
          if (remainingPadBytes === 0) {
            phase = "header";
          }
        }
      }
    }

    if (
      phase === "file" ||
      phase === "pad" ||
      headerPos !== 0 ||
      remainingFileBytes !== 0 ||
      remainingPadBytes !== 0
    ) {
      throw bad("Tar archive is truncated.");
    }
    if (entryCount === 0) {
      throw bad("Tar archive contains no entries.");
    }

    return {
      entries,
      fileCount,
      dirCount,
      totalBytes: totalFileBytes,
    };
  } catch (err) {
    src.destroy();
    gunzip.destroy();
    if (isThermiteError(err)) throw err;
    const code = errCode(err);
    if (code === "ERR_BUFFER_TOO_LARGE") {
      throw bad(
        `Decompressed archive exceeds maximum uncompressed size (${maxUncompressedBytes} bytes).`,
      );
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw bad(`Invalid or unsafe gzip/tar archive: ${msg}`);
  } finally {
    if (currentFh) {
      await currentFh.close().catch(() => {});
      currentFh = null;
    }
  }
}

/**
 * Resolves the extracted plugin root inside a staging directory, supporting either:
 * - flat archive root (`<stageDir>/plugin.json`), or
 * - single top-level directory (`<stageDir>/<dir>/plugin.json`).
 * Verifies every inspected path via `lstat` (no symlinks).
 */
export async function resolveExtractedPluginRoot(stageDir: string): Promise<string> {
  const stageAbs = resolve(stageDir);
  await assertRealDirectory(stageAbs, "staging directory");

  const directManifest = join(stageAbs, "plugin.json");
  const directStat = await lstat(directManifest).catch(() => null);
  if (directStat) {
    if (directStat.isSymbolicLink() || !directStat.isFile()) {
      throw bad("Extracted plugin.json must be a regular non-symlink file.");
    }
    return stageAbs;
  }

  const topEntries = await readdir(stageAbs, { withFileTypes: true });
  if (topEntries.length !== 1) {
    throw bad("Extracted plugin archive must contain plugin.json at root or a single folder.");
  }
  const only = topEntries[0];
  if (!only) {
    throw bad("Extracted plugin archive is empty.");
  }
  const nestedDir = resolve(stageAbs, only.name);
  if (!nestedDir.startsWith(`${stageAbs}${sep}`)) {
    throw bad("Extracted plugin directory escapes staging directory.");
  }
  const nestedStat = await lstat(nestedDir);
  if (nestedStat.isSymbolicLink() || !nestedStat.isDirectory()) {
    throw bad("Extracted plugin archive must contain plugin.json at root or a single folder.");
  }
  const nestedManifest = join(nestedDir, "plugin.json");
  const nestedManifestStat = await lstat(nestedManifest).catch(() => null);
  if (!nestedManifestStat || nestedManifestStat.isSymbolicLink() || !nestedManifestStat.isFile()) {
    throw bad("Extracted plugin archive is missing plugin.json.");
  }
  return nestedDir;
}
