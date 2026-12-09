#!/usr/bin/env node
// @ts-check
// Zero-dependency Node 22 static asset extractor for the bundled Core `notebooks` plugin.
//
// Downloads (or reads via `--from-wheel`) the SHA-256-pinned official Project Jupyter
// BSD-3-Clause wheels (`notebook` 7.x + matching `jupyterlab` 4.x themes & schemas),
// verifies exact SHA-256 digests before parsing, unpacks strictly static frontend assets
// (`static/`, `themes/`, `schemas/`, `LICENSE*`) using a pure-Node ZIP reader (zero Python,
// zero external unzip binary), and writes `manifest.json` into the gitignored dist directory.
//
// Usage:
//   node scripts/build-notebooks-ui.mjs
//   node scripts/build-notebooks-ui.mjs --check
//   node scripts/build-notebooks-ui.mjs --out /tmp/notebooks-ui-dist
//   node scripts/build-notebooks-ui.mjs --from-wheel /path/to/notebook-*.whl --from-wheel /path/to/jupyterlab-*.whl

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, inflateRawSync } from "node:zlib";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = resolve(dirname(SCRIPT_PATH), "..");

export const DEFAULT_OUT_DIR = resolve(
  DEFAULT_REPO_ROOT,
  "packages/control/src/plugins/notebooks/jupyter-ui/dist",
);

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LFH_SIG = 0x04034b50;

const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATE = 8;

const UNIX_MODE_TYPE_MASK = 0o170000;
const UNIX_MODE_REG = 0o100000;
const UNIX_MODE_DIR = 0o040000;
const UNIX_MODE_LNK = 0o120000;

export const MAX_WHEEL_BYTES = 32 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 10_000;
export const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
export const MAX_TOTAL_EXTRACTED_BYTES = 64 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

/**
 * Strictly static asset extensions allowed in extracted output (zero Python/shell/binary executables).
 */
const ALLOWED_STATIC_EXTENSIONS = new Set([
  ".js",
  ".css",
  ".json",
  ".orig",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".svg",
  ".png",
  ".ico",
  ".txt",
]);

/**
 * @typedef {{
 *   readonly kind: "prefix";
 *   readonly from: string;
 *   readonly to: string;
 * } | {
 *   readonly kind: "file";
 *   readonly from: string;
 *   readonly to: string;
 * }} WheelExtractRule
 */

/**
 * @typedef {{
 *   readonly name: string;
 *   readonly version: string;
 *   readonly license: string;
 *   readonly filename: string;
 *   readonly url: string;
 *   readonly sha256: string;
 *   readonly extractRules: readonly WheelExtractRule[];
 * }} PinnedWheelSpec
 */

/**
 * @typedef {{
 *   readonly name: string;
 *   readonly compressionMethod: number;
 *   readonly crc32: number;
 *   readonly compressedSize: number;
 *   readonly uncompressedSize: number;
 *   readonly externalAttrs: number;
 *   readonly localHeaderOffset: number;
 *   readonly isDirectory: boolean;
 * }} ZipCentralEntry
 */

/**
 * @typedef {{
 *   readonly name: string;
 *   readonly data: Buffer;
 * }} ExtractedZipEntry
 */

/**
 * @typedef {{
 *   readonly name: string;
 *   readonly version: string;
 *   readonly license: string;
 *   readonly filename: string;
 *   readonly url: string;
 *   readonly sha256: string;
 *   readonly extractedFiles: number;
 *   readonly extractedBytes: number;
 * }} ManifestWheelRecord
 */

/**
 * @typedef {{
 *   readonly schemaVersion: 1;
 *   readonly version: string;
 *   readonly jupyterlabVersion: string | null;
 *   readonly license: string;
 *   readonly staticPrefix: string;
 *   readonly themesPrefix: string;
 *   readonly schemasPrefix: string;
 *   readonly entryFiles: {
 *     readonly mainJs: string | null;
 *     readonly coreJs: string | null;
 *     readonly themes: {
 *       readonly light: string | null;
 *       readonly dark: string | null;
 *       readonly darkHighContrast: string | null;
 *     };
 *     readonly licenses: readonly string[];
 *   };
 *   readonly wheels: readonly ManifestWheelRecord[];
 *   readonly sha256: string;
 *   readonly totalFiles: number;
 *   readonly totalBytes: number;
 * }} NotebooksUiManifest
 */

/**
 * Pinned official Project Jupyter BSD-3-Clause wheels verified against PyPI JSON API.
 * `notebook` 7.6.6 bundles the compiled Notebook 7 webpack static app and `@jupyter-notebook/*`
 * schemas; `jupyterlab` 4.6.7 supplies the matching `@jupyterlab/theme-{light,dark,dark-high-contrast}-extension`
 * CSS themes and `@jupyterlab/*` settings schemas required by Notebook 7 at runtime.
 * @type {readonly PinnedWheelSpec[]}
 */
export const PINNED_WHEELS = Object.freeze([
  {
    name: "notebook",
    version: "7.6.6",
    license: "BSD-3-Clause",
    filename: "notebook-7.6.6-py3-none-any.whl",
    url: "https://files.pythonhosted.org/packages/fc/0f/08e3c64ef2f2a27d6d8956e792b5c2f1c94311553785f445ad31e9878bcb/notebook-7.6.6-py3-none-any.whl",
    sha256: "24af37c424a6591741f2859ce2f0a7a3bbbdde17dc9ec6f4a73cf5c26fcaa1e7",
    extractRules: [
      { kind: "prefix", from: "notebook/static/", to: "static/" },
      {
        kind: "prefix",
        from: "notebook-7.6.6.data/data/share/jupyter/lab/schemas/",
        to: "schemas/",
      },
      {
        kind: "file",
        from: "notebook-7.6.6.dist-info/licenses/LICENSE",
        to: "LICENSE-notebook",
      },
    ],
  },
  {
    name: "jupyterlab",
    version: "4.6.7",
    license: "BSD-3-Clause",
    filename: "jupyterlab-4.6.7-py3-none-any.whl",
    url: "https://files.pythonhosted.org/packages/d5/ee/3e7f0276e56285b948eade0fb4009299d9fc97e8fff657d4fd291b051df8/jupyterlab-4.6.7-py3-none-any.whl",
    sha256: "82e0cf5e5b6e84783712a72248439089f8405f3d78ccae02f3a4e38d63584af3",
    extractRules: [
      { kind: "prefix", from: "jupyterlab/themes/", to: "themes/" },
      { kind: "prefix", from: "jupyterlab/schemas/", to: "schemas/" },
      {
        kind: "file",
        from: "jupyterlab-4.6.7.dist-info/licenses/LICENSE",
        to: "LICENSE-jupyterlab",
      },
    ],
  },
]);

/**
 * Deterministic ASCII comparator (locale-independent).
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Computes lowercase SHA-256 hex digest for a Buffer or string.
 * @param {Buffer | string} input
 * @returns {string}
 */
export function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Constant-time comparison of two lowercase 64-char SHA-256 hex digests.
 * @param {string} actual
 * @param {string} expected
 * @returns {boolean}
 */
export function verifySha256Hex(actual, expected) {
  const a = actual.trim().toLowerCase();
  const b = expected.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(a) || !SHA256_HEX_RE.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/**
 * Computes a deterministic composite SHA-256 digest over a list of pinned wheel identities.
 * @param {readonly { name: string; version: string; sha256: string }[]} wheels
 * @returns {string}
 */
export function computeWheelsManifestSha256(wheels) {
  const canonical = [...wheels]
    .sort((a, b) => compareAscii(a.name, b.name))
    .map((w) => `${w.name}@${w.version}:${w.sha256.toLowerCase()}`)
    .join("\n");
  return sha256Hex(`${canonical}\n`);
}

/**
 * Validates an archive entry path against zip-slip (`..`), absolute paths, backslashes,
 * drive letters, and control characters.
 * @param {string} rawPath
 * @returns {string}
 */
export function validateZipEntryPath(rawPath) {
  if (!rawPath || rawPath.length === 0) {
    throw new Error("ZIP entry has an empty path");
  }
  for (let i = 0; i < rawPath.length; i += 1) {
    const code = rawPath.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new Error(`ZIP entry contains control character: ${JSON.stringify(rawPath)}`);
    }
  }
  if (rawPath.includes("\\")) {
    throw new Error(`ZIP entry contains backslash path separator: ${JSON.stringify(rawPath)}`);
  }
  if (rawPath.startsWith("/") || WINDOWS_DRIVE_RE.test(rawPath)) {
    throw new Error(`ZIP entry uses absolute path (zip-slip rejected): ${JSON.stringify(rawPath)}`);
  }

  const isDir = rawPath.endsWith("/");
  const trimmed = isDir ? rawPath.slice(0, -1) : rawPath;
  if (trimmed.length === 0) {
    throw new Error(`ZIP entry has invalid root path: ${JSON.stringify(rawPath)}`);
  }

  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new Error(`ZIP entry contains unsafe path segment (zip-slip rejected): ${rawPath}`);
    }
  }
  return rawPath;
}

/**
 * Validates that a relative destination path stays strictly inside `baseDir`.
 * @param {string} baseDir
 * @param {string} relPath
 * @returns {string}
 */
function resolveSafeDestPath(baseDir, relPath) {
  validateZipEntryPath(relPath);
  if (relPath.endsWith("/")) {
    throw new Error(`Destination path cannot be a directory: ${relPath}`);
  }
  const root = resolve(baseDir);
  const full = resolve(root, relPath);
  if (full !== root && !full.startsWith(`${root}${sep}`)) {
    throw new Error(`Resolved path escapes output directory: ${relPath}`);
  }
  return full;
}

/**
 * Locates the End of Central Directory (EOCD) record offset in a ZIP buffer.
 * @param {Buffer} buf
 * @returns {number}
 */
function findZipEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let offset = buf.length - 22; offset >= minOffset; offset -= 1) {
    if (buf.readUInt32LE(offset) !== ZIP_EOCD_SIG) continue;
    const commentLen = buf.readUInt16LE(offset + 20);
    if (offset + 22 + commentLen === buf.length) {
      return offset;
    }
  }
  throw new Error("Invalid ZIP archive: End of Central Directory record not found");
}

/**
 * Parses the Central Directory of a standard 32-bit ZIP buffer, enforcing symlink,
 * encryption, entry-count, and zip-slip defenses up front.
 * @param {Buffer} buf
 * @param {{ maxEntries?: number }} [opts]
 * @returns {ZipCentralEntry[]}
 */
export function parseZipCentralDirectory(buf, opts = {}) {
  const maxEntries = opts.maxEntries ?? MAX_ZIP_ENTRIES;
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error("Invalid ZIP archive: buffer too small");
  }

  const eocdOffset = findZipEocdOffset(buf);
  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdDiskNumber = buf.readUInt16LE(eocdOffset + 6);
  const diskEntryCount = buf.readUInt16LE(eocdOffset + 8);
  const totalEntryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || cdDiskNumber !== 0 || diskEntryCount !== totalEntryCount) {
    throw new Error("Multi-disk ZIP archives are not supported");
  }
  if (totalEntryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("ZIP64 archives are not supported");
  }
  if (totalEntryCount > maxEntries) {
    throw new Error(`ZIP entry count ${totalEntryCount} exceeds limit (${maxEntries})`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("Invalid ZIP archive: Central Directory extends past EOCD");
  }

  /** @type {ZipCentralEntry[]} */
  const entries = [];
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < totalEntryCount; i += 1) {
    if (cursor + 46 > cdEnd) {
      throw new Error("Invalid ZIP archive: truncated Central Directory header");
    }
    if (buf.readUInt32LE(cursor) !== ZIP_CD_SIG) {
      throw new Error(`Invalid ZIP archive: bad Central Directory signature at offset ${cursor}`);
    }

    const flags = buf.readUInt16LE(cursor + 8);
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const entryCrc32 = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttrs = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen;
    if (nextCursor > cdEnd) {
      throw new Error("Invalid ZIP archive: Central Directory entry extends past directory end");
    }

    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    validateZipEntryPath(name);

    if ((flags & 0x01) !== 0) {
      throw new Error(`Encrypted ZIP entries are not supported: ${name}`);
    }

    const unixType = (externalAttrs >>> 16) & UNIX_MODE_TYPE_MASK;
    if (unixType === UNIX_MODE_LNK) {
      throw new Error(`Symlink ZIP entries are forbidden: ${name}`);
    }
    if (unixType !== 0 && unixType !== UNIX_MODE_REG && unixType !== UNIX_MODE_DIR) {
      throw new Error(`Unsupported special file mode (0o${unixType.toString(8)}) in ZIP: ${name}`);
    }

    const isDirectory = name.endsWith("/") || unixType === UNIX_MODE_DIR;
    entries.push({
      name,
      compressionMethod,
      crc32: entryCrc32,
      compressedSize,
      uncompressedSize,
      externalAttrs,
      localHeaderOffset,
      isDirectory,
    });
    cursor = nextCursor;
  }

  return entries;
}

/**
 * Extracts and verifies a single Central Directory entry from a ZIP buffer.
 * Enforces compression allowlist (stored/deflate), max output size, exact uncompressed length,
 * and IEEE CRC-32 verification.
 * @param {Buffer} buf
 * @param {ZipCentralEntry} entry
 * @param {{ maxEntryBytes?: number }} [opts]
 * @returns {Buffer}
 */
export function readZipEntryData(buf, entry, opts = {}) {
  const maxEntryBytes = opts.maxEntryBytes ?? MAX_ENTRY_BYTES;
  if (entry.uncompressedSize > maxEntryBytes) {
    throw new Error(
      `ZIP entry "${entry.name}" uncompressed size (${entry.uncompressedSize} B) exceeds limit (${maxEntryBytes} B)`,
    );
  }
  const lfh = entry.localHeaderOffset;
  if (lfh + 30 > buf.length) {
    throw new Error(`ZIP entry "${entry.name}" local header offset out of bounds`);
  }
  if (buf.readUInt32LE(lfh) !== ZIP_LFH_SIG) {
    throw new Error(`ZIP entry "${entry.name}" has invalid Local File Header signature`);
  }

  const localNameLen = buf.readUInt16LE(lfh + 26);
  const localExtraLen = buf.readUInt16LE(lfh + 28);
  const dataStart = lfh + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) {
    throw new Error(`ZIP entry "${entry.name}" compressed data extends past archive end`);
  }

  const compressed = buf.subarray(dataStart, dataEnd);
  /** @type {Buffer} */
  let data;
  if (entry.compressionMethod === ZIP_METHOD_STORED) {
    if (compressed.length > maxEntryBytes) {
      throw new Error(
        `ZIP entry "${entry.name}" stored size (${compressed.length} B) exceeds limit (${maxEntryBytes} B)`,
      );
    }
    data = Buffer.from(compressed);
  } else if (entry.compressionMethod === ZIP_METHOD_DEFLATE) {
    try {
      data = inflateRawSync(compressed, { maxOutputLength: maxEntryBytes });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to inflate ZIP entry "${entry.name}": ${msg}`);
    }
  } else {
    throw new Error(
      `Unsupported ZIP compression method ${entry.compressionMethod} for "${entry.name}"`,
    );
  }

  if (data.length !== entry.uncompressedSize) {
    throw new Error(
      `ZIP entry "${entry.name}" size mismatch: header declared ${entry.uncompressedSize} B, got ${data.length} B`,
    );
  }
  const actualCrc = crc32(data) >>> 0;
  if (actualCrc !== entry.crc32) {
    throw new Error(
      `ZIP entry "${entry.name}" CRC-32 mismatch: expected 0x${entry.crc32.toString(16)}, got 0x${actualCrc.toString(16)}`,
    );
  }
  return data;
}

/**
 * Matches a wheel ZIP entry path against the wheel's static asset extraction rules.
 * Returns the target relative path under `dist/`, or `null` if the entry should be skipped.
 * @param {string} entryName
 * @param {readonly WheelExtractRule[]} rules
 * @returns {string | null}
 */
function matchExtractTarget(entryName, rules) {
  for (const rule of rules) {
    if (rule.kind === "file") {
      if (entryName === rule.from) {
        return rule.to;
      }
      continue;
    }
    if (entryName.startsWith(rule.from)) {
      const rest = entryName.slice(rule.from.length);
      if (!rest || rest.endsWith("/")) return null;
      const ext = extname(rest).toLowerCase();
      if (!ALLOWED_STATIC_EXTENSIONS.has(ext)) {
        throw new Error(
          `Disallowed file extension "${ext || "(none)"}" inside extracted static prefix: ${entryName}`,
        );
      }
      return `${rule.to}${rest}`;
    }
  }
  return null;
}

/**
 * Downloads a wheel over HTTPS with a strict response size cap and timeout.
 * @param {string} url
 * @param {{ fetchImpl?: typeof fetch; maxBytes?: number; timeoutMs?: number }} [opts]
 * @returns {Promise<Buffer>}
 */
async function downloadWheel(url, opts = {}) {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") {
    throw new Error(`Wheel URL must use https:// (got ${parsed.protocol}): ${url}`);
  }
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const maxBytes = opts.maxBytes ?? MAX_WHEEL_BYTES;
  const timeoutMs = opts.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;

  const response = await fetchFn(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "user-agent": "thermite-build-notebooks-ui/1" },
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} downloading wheel ${url}`);
  }

  const contentLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`Wheel download exceeds ${maxBytes} B limit (${contentLength} B): ${url}`);
  }

  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(`Wheel download exceeds ${maxBytes} B limit (${ab.byteLength} B): ${url}`);
    }
    return Buffer.from(ab);
  }

  const reader = response.body.getReader();
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Wheel download exceeded ${maxBytes} B limit: ${url}`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/**
 * Verifies a wheel buffer against its pinned SHA-256 and extracts allowlisted static assets
 * into `outDir`.
 * @param {Buffer} wheelBuf
 * @param {PinnedWheelSpec} spec
 * @param {string} outDir
 * @param {{
 *   maxEntries?: number;
 *   maxEntryBytes?: number;
 *   maxTotalBytes?: number;
 *   seenDestPaths?: Set<string>;
 *   totalBytesSoFar?: number;
 * }} [opts]
 * @returns {{
 *   extractedPaths: string[];
 *   extractedFiles: number;
 *   extractedBytes: number;
 *   actualSha256: string;
 * }}
 */
export function extractWheelBuffer(wheelBuf, spec, outDir, opts = {}) {
  const actualSha256 = sha256Hex(wheelBuf);
  if (!verifySha256Hex(actualSha256, spec.sha256)) {
    throw new Error(
      `SHA-256 mismatch for ${spec.filename}: expected ${spec.sha256}, got ${actualSha256}`,
    );
  }

  const entries = parseZipCentralDirectory(wheelBuf, {
    maxEntries: opts.maxEntries ?? MAX_ZIP_ENTRIES,
  });
  const maxEntryBytes = opts.maxEntryBytes ?? MAX_ENTRY_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? MAX_TOTAL_EXTRACTED_BYTES;
  const seenDestPaths = opts.seenDestPaths ?? new Set();
  let runningTotalBytes = opts.totalBytesSoFar ?? 0;

  /** @type {string[]} */
  const extractedPaths = [];
  let extractedBytes = 0;

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const relDest = matchExtractTarget(entry.name, spec.extractRules);
    if (!relDest) continue;

    if (seenDestPaths.has(relDest)) {
      throw new Error(`Duplicate extracted asset destination path: ${relDest}`);
    }
    const absDest = resolveSafeDestPath(outDir, relDest);
    const data = readZipEntryData(wheelBuf, entry, { maxEntryBytes });

    runningTotalBytes += data.length;
    if (runningTotalBytes > maxTotalBytes) {
      throw new Error(
        `Total extracted size (${runningTotalBytes} B) exceeds limit (${maxTotalBytes} B)`,
      );
    }

    mkdirSync(dirname(absDest), { recursive: true });
    writeFileSync(absDest, data);
    seenDestPaths.add(relDest);
    extractedPaths.push(relDest);
    extractedBytes += data.length;
  }

  extractedPaths.sort(compareAscii);
  return {
    extractedPaths,
    extractedFiles: extractedPaths.length,
    extractedBytes,
    actualSha256,
  };
}

/**
 * Discovers Notebook 7 entry script, core bundle, theme CSS files, and licenses from the
 * sorted list of extracted relative paths.
 * @param {readonly string[]} allRelPaths
 * @returns {NotebooksUiManifest["entryFiles"]}
 */
function discoverEntryFiles(allRelPaths) {
  const mainJs = allRelPaths.find((p) => /^static\/main\.[a-zA-Z0-9._-]+\.js$/.test(p)) ?? null;
  const coreJs =
    allRelPaths.find((p) => /^static\/notebook_core\.[a-zA-Z0-9._-]+\.js$/.test(p)) ?? null;
  const light =
    allRelPaths.find((p) => p === "themes/@jupyterlab/theme-light-extension/index.css") ?? null;
  const dark =
    allRelPaths.find((p) => p === "themes/@jupyterlab/theme-dark-extension/index.css") ?? null;
  const darkHighContrast =
    allRelPaths.find(
      (p) => p === "themes/@jupyterlab/theme-dark-high-contrast-extension/index.css",
    ) ?? null;
  const licenses = allRelPaths.filter((p) => p.startsWith("LICENSE")).sort(compareAscii);

  return {
    mainJs,
    coreJs,
    themes: { light, dark, darkHighContrast },
    licenses,
  };
}

/**
 * Resolves a `--from-wheel` argument map (`wheelName -> localPath`) from CLI flag values.
 * Accepts either `name=/path/to/file.whl` or `/path/to/notebook-7.6.6-py3-none-any.whl`.
 * @param {readonly string[]} fromWheelArgs
 * @param {readonly PinnedWheelSpec[]} wheels
 * @returns {Map<string, string>}
 */
export function resolveLocalWheelMap(fromWheelArgs, wheels) {
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const raw of fromWheelArgs) {
    const eqIdx = raw.indexOf("=");
    if (eqIdx > 0) {
      const key = raw.slice(0, eqIdx).trim();
      const filePath = raw.slice(eqIdx + 1).trim();
      const matched = wheels.find((w) => w.name === key);
      if (!matched) {
        throw new Error(
          `Unknown wheel name "${key}" in --from-wheel (expected one of: ${wheels.map((w) => w.name).join(", ")})`,
        );
      }
      map.set(matched.name, resolve(filePath));
      continue;
    }

    const absPath = resolve(raw);
    const base = basename(absPath);
    const matched =
      wheels.find((w) => w.filename === base) ??
      wheels.find((w) => base.startsWith(`${w.name}-`)) ??
      (wheels.length === 1 ? wheels[0] : undefined);
    if (!matched) {
      throw new Error(
        `Cannot match --from-wheel "${raw}" to a pinned wheel (expected ${wheels.map((w) => w.filename).join(" or ")}, or pass <name>=<path>)`,
      );
    }
    map.set(matched.name, absPath);
  }
  return map;
}

/**
 * Downloads (or loads locally via `localWheels`), SHA-256 verifies, and extracts the pinned
 * Jupyter Notebook 7 + JupyterLab theme/schema wheels atomically into `outDir`.
 * @param {{
 *   outDir?: string;
 *   wheels?: readonly PinnedWheelSpec[];
 *   localWheels?: ReadonlyMap<string, string>;
 *   fetchImpl?: typeof fetch;
 *   maxWheelBytes?: number;
 *   maxEntries?: number;
 *   maxEntryBytes?: number;
 *   maxTotalBytes?: number;
 * }} [options]
 * @returns {Promise<NotebooksUiManifest>}
 */
export async function buildNotebooksUi(options = {}) {
  const outDir = resolve(options.outDir ?? DEFAULT_OUT_DIR);
  const wheels = options.wheels ?? PINNED_WHEELS;
  const localWheels = options.localWheels ?? new Map();
  if (wheels.length === 0) {
    throw new Error("At least one pinned wheel specification is required");
  }

  const parentDir = dirname(outDir);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = join(
    parentDir,
    `.${basename(outDir)}.staging-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  mkdirSync(stageDir, { recursive: true });

  try {
    /** @type {Set<string>} */
    const seenDestPaths = new Set();
    /** @type {string[]} */
    const allRelPaths = [];
    /** @type {ManifestWheelRecord[]} */
    const wheelRecords = [];
    let totalBytes = 0;

    for (const spec of wheels) {
      const localPath = localWheels.get(spec.name);
      /** @type {Buffer} */
      let wheelBuf;
      if (localPath !== undefined) {
        if (!existsSync(localPath)) {
          throw new Error(`Local wheel file not found: ${localPath}`);
        }
        wheelBuf = readFileSync(localPath);
      } else {
        wheelBuf = await downloadWheel(spec.url, {
          fetchImpl: options.fetchImpl,
          maxBytes: options.maxWheelBytes ?? MAX_WHEEL_BYTES,
        });
      }

      const extracted = extractWheelBuffer(wheelBuf, spec, stageDir, {
        maxEntries: options.maxEntries,
        maxEntryBytes: options.maxEntryBytes,
        maxTotalBytes: options.maxTotalBytes,
        seenDestPaths,
        totalBytesSoFar: totalBytes,
      });

      if (extracted.extractedFiles === 0) {
        throw new Error(`Wheel ${spec.filename} produced 0 extracted static files`);
      }

      totalBytes += extracted.extractedBytes;
      allRelPaths.push(...extracted.extractedPaths);
      wheelRecords.push({
        name: spec.name,
        version: spec.version,
        license: spec.license,
        filename: spec.filename,
        url: spec.url,
        sha256: spec.sha256,
        extractedFiles: extracted.extractedFiles,
        extractedBytes: extracted.extractedBytes,
      });
    }

    allRelPaths.sort(compareAscii);
    const notebookWheel = wheels.find((w) => w.name === "notebook") ?? wheels[0];
    const jupyterlabWheel = wheels.find((w) => w.name === "jupyterlab") ?? null;
    if (!notebookWheel) {
      throw new Error("Missing primary notebook wheel specification");
    }

    const entryFiles = discoverEntryFiles(allRelPaths);
    /** @type {NotebooksUiManifest} */
    const manifest = {
      schemaVersion: 1,
      version: notebookWheel.version,
      jupyterlabVersion: jupyterlabWheel ? jupyterlabWheel.version : null,
      license: notebookWheel.license,
      staticPrefix: "static",
      themesPrefix: "themes",
      schemasPrefix: "schemas",
      entryFiles,
      wheels: wheelRecords,
      sha256: computeWheelsManifestSha256(wheels),
      totalFiles: allRelPaths.length,
      totalBytes,
    };

    writeFileSync(join(stageDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

    rmSync(outDir, { recursive: true, force: true });
    renameSync(stageDir, outDir);
    return manifest;
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Verifies an existing extracted `dist/` directory against pinned wheel SHA-256 digests
 * with zero network calls.
 * @param {string} [outDir]
 * @param {readonly PinnedWheelSpec[]} [expectedWheels]
 * @returns {{ ok: true; manifest: NotebooksUiManifest } | { ok: false; errors: string[] }}
 */
export function verifyNotebooksUiDist(outDir = DEFAULT_OUT_DIR, expectedWheels = PINNED_WHEELS) {
  const resolvedOut = resolve(outDir);
  const manifestPath = join(resolvedOut, "manifest.json");
  if (!existsSync(manifestPath)) {
    return {
      ok: false,
      errors: [`Missing manifest.json at ${manifestPath} (run: npm run build:notebooks-ui)`],
    };
  }

  /** @type {unknown} */
  let raw;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, errors: [`Invalid JSON in ${manifestPath}: ${msg}`] };
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: [`${manifestPath} must contain a JSON object`] };
  }

  const manifest = /** @type {Record<string, unknown>} */ (raw);
  /** @type {string[]} */
  const errors = [];

  const expectedCompositeSha = computeWheelsManifestSha256(expectedWheels);
  if (
    typeof manifest.sha256 !== "string" ||
    !verifySha256Hex(manifest.sha256, expectedCompositeSha)
  ) {
    errors.push(
      `manifest.sha256 mismatch: expected ${expectedCompositeSha}, got ${String(manifest.sha256)}`,
    );
  }

  const notebookWheel = expectedWheels.find((w) => w.name === "notebook") ?? expectedWheels[0];
  if (notebookWheel && manifest.version !== notebookWheel.version) {
    errors.push(
      `manifest.version mismatch: expected ${notebookWheel.version}, got ${String(manifest.version)}`,
    );
  }

  const manifestWheels = Array.isArray(manifest.wheels) ? manifest.wheels : [];
  if (manifestWheels.length !== expectedWheels.length) {
    errors.push(
      `manifest.wheels length mismatch: expected ${expectedWheels.length}, got ${manifestWheels.length}`,
    );
  }

  for (const expected of expectedWheels) {
    const found = manifestWheels.find(
      (w) =>
        typeof w === "object" &&
        w !== null &&
        !Array.isArray(w) &&
        /** @type {Record<string, unknown>} */ (w).name === expected.name,
    );
    if (!found || typeof found !== "object" || Array.isArray(found)) {
      errors.push(`manifest.wheels missing pinned wheel "${expected.name}"`);
      continue;
    }
    const rec = /** @type {Record<string, unknown>} */ (found);
    if (rec.version !== expected.version) {
      errors.push(
        `wheel "${expected.name}" version mismatch: expected ${expected.version}, got ${String(rec.version)}`,
      );
    }
    if (rec.license !== expected.license) {
      errors.push(
        `wheel "${expected.name}" license mismatch: expected ${expected.license}, got ${String(rec.license)}`,
      );
    }
    if (rec.url !== expected.url) {
      errors.push(`wheel "${expected.name}" URL mismatch`);
    }
    if (typeof rec.sha256 !== "string" || !verifySha256Hex(rec.sha256, expected.sha256)) {
      errors.push(
        `wheel "${expected.name}" sha256 mismatch: expected ${expected.sha256}, got ${String(rec.sha256)}`,
      );
    }
  }

  const entryFiles =
    manifest.entryFiles &&
    typeof manifest.entryFiles === "object" &&
    !Array.isArray(manifest.entryFiles)
      ? /** @type {Record<string, unknown>} */ (manifest.entryFiles)
      : null;
  if (!entryFiles) {
    errors.push("manifest.entryFiles is missing");
  } else {
    /** @type {string[]} */
    const requiredPaths = [];
    if (typeof entryFiles.mainJs === "string") requiredPaths.push(entryFiles.mainJs);
    else errors.push("manifest.entryFiles.mainJs is missing");

    if (typeof entryFiles.coreJs === "string") requiredPaths.push(entryFiles.coreJs);

    const themes =
      entryFiles.themes &&
      typeof entryFiles.themes === "object" &&
      !Array.isArray(entryFiles.themes)
        ? /** @type {Record<string, unknown>} */ (entryFiles.themes)
        : null;
    if (themes) {
      for (const key of ["light", "dark", "darkHighContrast"]) {
        if (typeof themes[key] === "string") {
          requiredPaths.push(/** @type {string} */ (themes[key]));
        }
      }
    }

    if (Array.isArray(entryFiles.licenses)) {
      for (const lic of entryFiles.licenses) {
        if (typeof lic === "string") requiredPaths.push(lic);
      }
    }

    for (const rel of requiredPaths) {
      try {
        const abs = resolveSafeDestPath(resolvedOut, rel);
        if (!existsSync(abs)) {
          errors.push(`Missing extracted asset declared in manifest.json: ${rel}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Unsafe asset path in manifest.json (${rel}): ${msg}`);
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, manifest: /** @type {NotebooksUiManifest} */ (raw) };
}

/**
 * Parses CLI flags for `scripts/build-notebooks-ui.mjs`.
 * @param {readonly string[]} argv
 * @returns {{ check: boolean; outDir: string; fromWheels: string[]; help: boolean }}
 */
export function parseCliArgs(argv) {
  let check = false;
  let help = false;
  let outDir = DEFAULT_OUT_DIR;
  /** @type {string[]} */
  const fromWheels = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--out") {
      const next = argv[i + 1];
      if (!next) throw new Error("--out requires a directory path");
      outDir = resolve(next);
      i += 1;
    } else if (arg?.startsWith("--out=")) {
      const val = arg.slice("--out=".length);
      if (!val) throw new Error("--out requires a directory path");
      outDir = resolve(val);
    } else if (arg === "--from-wheel") {
      const next = argv[i + 1];
      if (!next) throw new Error("--from-wheel requires a local wheel path");
      fromWheels.push(next);
      i += 1;
    } else if (arg?.startsWith("--from-wheel=")) {
      const val = arg.slice("--from-wheel=".length);
      if (!val) throw new Error("--from-wheel requires a local wheel path");
      fromWheels.push(val);
    } else {
      throw new Error(`Unknown argument: ${String(arg)}`);
    }
  }
  return { check, outDir, fromWheels, help };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        "Usage: node scripts/build-notebooks-ui.mjs [options]",
        "",
        "Options:",
        "  --check                       Verify dist/manifest.json matches pinned SHA-256 (0 network)",
        "  --out <dir>                   Output directory (default: packages/control/src/plugins/notebooks/jupyter-ui/dist)",
        "  --from-wheel [<name>=]<path>  Use a local .whl file instead of downloading (repeatable)",
        "  -h, --help                    Show this help message",
      ].join("\n"),
    );
    return;
  }

  if (opts.check) {
    const result = verifyNotebooksUiDist(opts.outDir, PINNED_WHEELS);
    if (!result.ok) {
      for (const err of result.errors) {
        console.error(`build-notebooks-ui --check: ${err}`);
      }
      process.exit(1);
    }
    console.log(
      `build-notebooks-ui --check: ok (notebook ${result.manifest.version}, jupyterlab ${result.manifest.jupyterlabVersion ?? "none"}, ${result.manifest.totalFiles} files, sha256=${result.manifest.sha256.slice(0, 16)}...)`,
    );
    return;
  }

  const localWheels = resolveLocalWheelMap(opts.fromWheels, PINNED_WHEELS);
  const manifest = await buildNotebooksUi({
    outDir: opts.outDir,
    wheels: PINNED_WHEELS,
    localWheels,
  });
  console.log(
    `build-notebooks-ui: extracted notebook ${manifest.version} + jupyterlab ${manifest.jupyterlabVersion ?? "none"} (${manifest.totalFiles} files, ${(manifest.totalBytes / (1024 * 1024)).toFixed(2)} MiB) -> ${opts.outDir}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  await main().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`build-notebooks-ui: ${msg}`);
    process.exit(1);
  });
}
