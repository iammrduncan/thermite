import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { ThermiteError } from "@thermite/core/errors";
import {
  type AgentExtensionSkillFile,
  computeSkillPackageManifest,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_PACKAGE_BYTES,
  MAX_SKILL_PACKAGE_FILES,
  validateSkillFilePath,
  validateStaticUtf8Content,
} from "@thermite/core/plugin";

/** Maximum raw `.zip` archive payload accepted via JSON/base64 upload (fits under Control 2 MiB JSON cap). */
export const MAX_SKILL_ZIP_BYTES = 1024 * 1024;
const MAX_ZIP_CENTRAL_ENTRIES = 256;

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_TYPE = 0o120000;
const UNIX_DIR_TYPE = 0o040000;
const UNIX_REG_TYPE = 0o100000;

export type SkillPackageFileWithBytes = AgentExtensionSkillFile &
  Readonly<{
    utf8Bytes: number;
    /** Always false: every file in a skill package (including `scripts/*`) is static UTF-8 reference text. */
    executable: false;
  }>;

export type ParsedSkillPackage = Readonly<{
  files: readonly SkillPackageFileWithBytes[];
  manifestText: string;
  manifestSha256: string;
  totalBytes: number;
  markdown: string;
}>;

export type RawSkillFileInput = Readonly<{
  path: string;
  contentUtf8: string;
  isSymlink?: boolean;
}>;

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// IEEE 802.3 CRC-32 table (computed once at startup with 256 entries, 0 external deps).
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Bytes(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.byteLength; i += 1) {
    const byte = data[i] ?? 0;
    crc = (CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readU16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

function findEocdOffset(buf: Uint8Array, view: DataView): number {
  const minOffset = Math.max(0, buf.byteLength - 22 - 65535);
  for (let pos = buf.byteLength - 22; pos >= minOffset; pos -= 1) {
    if (readU32(view, pos) === EOCD_SIG) {
      const commentLen = readU16(view, pos + 20);
      if (pos + 22 + commentLen === buf.byteLength) {
        return pos;
      }
    }
  }
  return -1;
}

function validateZipEntryPathRaw(rawName: string, isDir: boolean): string {
  if (!rawName || rawName.includes("\0")) {
    throw new ThermiteError("VALIDATION_ERROR", "ZIP entry path is empty or contains NUL bytes.");
  }
  if (rawName.includes("\\")) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `ZIP entry path "${rawName}" contains forbidden backslash separator.`,
    );
  }
  if (rawName.startsWith("/")) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `ZIP entry path "${rawName}" must not be absolute.`,
    );
  }
  if (/^[A-Za-z]:/.test(rawName)) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `ZIP entry path "${rawName}" must not contain a drive prefix.`,
    );
  }
  const normalized = isDir ? rawName.replace(/\/+$/, "") : rawName;
  if (isDir && !normalized) {
    return "";
  }
  const check = validateSkillFilePath(normalized);
  if (!check.ok) {
    throw new ThermiteError("VALIDATION_ERROR", `ZIP entry "${rawName}": ${check.error}`);
  }
  return check.path;
}

function maybeStripCommonRootDir(
  files: readonly RawSkillFileInput[],
): readonly RawSkillFileInput[] {
  if (files.length === 0) return files;
  if (files.some((f) => f.path === "SKILL.md")) return files;

  const firstSlash = files[0]?.path.indexOf("/") ?? -1;
  if (firstSlash <= 0) return files;
  const prefix = files[0]?.path.slice(0, firstSlash + 1) ?? "";
  if (!prefix) return files;
  if (!files.every((f) => f.path.startsWith(prefix) && f.path.length > prefix.length)) {
    return files;
  }
  const stripped = files.map((f) => ({ ...f, path: f.path.slice(prefix.length) }));
  return stripped.some((f) => f.path === "SKILL.md") ? stripped : files;
}

function finalizeSkillFiles(rawFiles: readonly RawSkillFileInput[]): ParsedSkillPackage {
  const computed = computeSkillPackageManifest(rawFiles, sha256Hex);
  const files: SkillPackageFileWithBytes[] = computed.files.map((f) => {
    const checked = validateStaticUtf8Content(f.contentUtf8, `Skill file "${f.path}"`);
    const utf8Bytes = checked.ok ? checked.bytes : Buffer.byteLength(f.contentUtf8, "utf8");
    return Object.freeze({
      path: f.path,
      contentUtf8: f.contentUtf8,
      sha256: f.sha256,
      utf8Bytes,
      executable: false as const,
    });
  });
  return Object.freeze({
    files: Object.freeze(files),
    manifestText: computed.manifestText,
    manifestSha256: computed.manifestSha256,
    totalBytes: computed.totalBytes,
    markdown: computed.markdown,
  });
}

/**
 * Validates and hashes a JSON skill package `{ files: [{ path, contentUtf8 }] }`.
 * Rejects traversal, symlinks, binaries/NUL, size overflows, and missing `SKILL.md`.
 * Every file (including `scripts/*`) is stored strictly as non-executable UTF-8 text.
 */
export function ingestSkillFilesJson(rawFiles: readonly RawSkillFileInput[]): ParsedSkillPackage {
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    throw new ThermiteError("VALIDATION_ERROR", "Skill package must contain at least one file.");
  }
  const normalized = maybeStripCommonRootDir(rawFiles);
  return finalizeSkillFiles(normalized);
}

/**
 * Zero-dependency bounded `.zip` parser using `node:zlib` `inflateRawSync`:
 * - Enforces `<= 1 MiB` compressed archive, `<= 512 KiB` total uncompressed, `<= 32` files,
 *   `<= 64 KiB` per file, `SKILL.md <= 32 KiB`
 * - Rejects encrypted entries, symlinks, FIFOs/devices, zip-slip (`..`, abs, `\`, drives),
 *   zip-bombs (bounded `maxOutputLength` during inflate), CRC mismatches, and binary/NUL content
 * - Computes canonical manifest SHA-256 via `@thermite/core/plugin` `computeSkillPackageManifest`
 */
export function parseSkillZipBuffer(zipBytes: Uint8Array): ParsedSkillPackage {
  if (!(zipBytes instanceof Uint8Array) || zipBytes.byteLength < 22) {
    throw new ThermiteError("VALIDATION_ERROR", "Invalid or empty ZIP archive.");
  }
  if (zipBytes.byteLength > MAX_SKILL_ZIP_BYTES) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `ZIP archive exceeds maximum allowed size (${MAX_SKILL_ZIP_BYTES} bytes).`,
    );
  }

  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const eocdOffset = findEocdOffset(zipBytes, view);
  if (eocdOffset < 0) {
    throw new ThermiteError("VALIDATION_ERROR", "ZIP End of Central Directory record not found.");
  }

  const diskNum = readU16(view, eocdOffset + 4);
  const cdDisk = readU16(view, eocdOffset + 6);
  const entriesOnDisk = readU16(view, eocdOffset + 8);
  const totalEntries = readU16(view, eocdOffset + 10);
  const cdSize = readU32(view, eocdOffset + 12);
  const cdOffset = readU32(view, eocdOffset + 16);

  if (diskNum !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new ThermiteError("VALIDATION_ERROR", "Multi-disk ZIP archives are not supported.");
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ThermiteError("VALIDATION_ERROR", "ZIP64 archives are not supported.");
  }
  if (totalEntries === 0) {
    throw new ThermiteError("VALIDATION_ERROR", "ZIP archive contains no entries.");
  }
  if (totalEntries > MAX_ZIP_CENTRAL_ENTRIES) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `ZIP archive has too many entries (${totalEntries} > ${MAX_ZIP_CENTRAL_ENTRIES}).`,
    );
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new ThermiteError("VALIDATION_ERROR", "ZIP central directory bounds are corrupted.");
  }

  const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
  const extracted: RawSkillFileInput[] = [];
  let totalUncompressed = 0;
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new ThermiteError("VALIDATION_ERROR", "Truncated ZIP central directory entry.");
    }
    if (readU32(view, cursor) !== CD_SIG) {
      throw new ThermiteError("VALIDATION_ERROR", "Invalid ZIP central directory signature.");
    }

    const versionMadeBy = readU16(view, cursor + 4);
    const gpFlag = readU16(view, cursor + 8);
    const method = readU16(view, cursor + 10);
    const expectedCrc = readU32(view, cursor + 16);
    const compSize = readU32(view, cursor + 20);
    const uncompSize = readU32(view, cursor + 24);
    const nameLen = readU16(view, cursor + 28);
    const extraLen = readU16(view, cursor + 30);
    const commentLen = readU16(view, cursor + 32);
    const externalAttr = readU32(view, cursor + 38);
    const localHeaderOffset = readU32(view, cursor + 42);

    const entryEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > cdOffset + cdSize) {
      throw new ThermiteError("VALIDATION_ERROR", "ZIP central directory entry overflows bounds.");
    }

    if ((gpFlag & 0x0001) !== 0 || (gpFlag & 0x0040) !== 0) {
      throw new ThermiteError("VALIDATION_ERROR", "Encrypted ZIP entries are forbidden.");
    }

    let rawName: string;
    try {
      rawName = utf8Decoder.decode(zipBytes.subarray(cursor + 46, cursor + 46 + nameLen));
    } catch {
      throw new ThermiteError("VALIDATION_ERROR", "ZIP entry filename is not valid UTF-8.");
    }

    const unixMode = (externalAttr >>> 16) & 0xffff;
    const unixType = unixMode & UNIX_FILE_TYPE_MASK;
    const isUnixAttr = versionMadeBy >>> 8 === 3 || unixType !== 0;

    if (isUnixAttr && unixType === UNIX_SYMLINK_TYPE) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Symlinks are forbidden in skill packages ("${rawName}").`,
      );
    }
    if (isUnixAttr && unixType !== 0 && unixType !== UNIX_REG_TYPE && unixType !== UNIX_DIR_TYPE) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Special filesystem entry "${rawName}" is forbidden in skill packages.`,
      );
    }

    const isDir = rawName.endsWith("/") || (isUnixAttr && unixType === UNIX_DIR_TYPE);
    const validatedPath = validateZipEntryPathRaw(rawName, isDir);
    cursor = entryEnd;

    if (isDir) {
      continue;
    }

    if (extracted.length >= MAX_SKILL_PACKAGE_FILES) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Skill package exceeds maximum of ${MAX_SKILL_PACKAGE_FILES} files.`,
      );
    }

    if (method !== ZIP_METHOD_STORE && method !== ZIP_METHOD_DEFLATE) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Unsupported ZIP compression method ${method} on "${validatedPath}".`,
      );
    }

    if (uncompSize > MAX_SKILL_FILE_BYTES) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Skill file "${validatedPath}" exceeds ${MAX_SKILL_FILE_BYTES} bytes.`,
      );
    }
    if (totalUncompressed + uncompSize > MAX_SKILL_PACKAGE_BYTES) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Skill package exceeds ${MAX_SKILL_PACKAGE_BYTES} bytes total uncompressed.`,
      );
    }

    if (localHeaderOffset + 30 > cdOffset) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Corrupted local file header offset for "${validatedPath}".`,
      );
    }
    if (readU32(view, localHeaderOffset) !== LFH_SIG) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Invalid local file header signature for "${validatedPath}".`,
      );
    }
    const localGpFlag = readU16(view, localHeaderOffset + 6);
    const localMethod = readU16(view, localHeaderOffset + 8);
    const localNameLen = readU16(view, localHeaderOffset + 26);
    const localExtraLen = readU16(view, localHeaderOffset + 28);
    if ((localGpFlag & 0x0001) !== 0 || (localGpFlag & 0x0040) !== 0) {
      throw new ThermiteError("VALIDATION_ERROR", "Encrypted ZIP entries are forbidden.");
    }
    if (localMethod !== method) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `ZIP local header method mismatch on "${validatedPath}".`,
      );
    }

    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > cdOffset || dataEnd < dataStart) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `ZIP compressed payload out of bounds for "${validatedPath}".`,
      );
    }

    const compressed = zipBytes.subarray(dataStart, dataEnd);
    const remainingBudget = Math.min(
      MAX_SKILL_FILE_BYTES,
      MAX_SKILL_PACKAGE_BYTES - totalUncompressed,
    );

    let uncompressed: Uint8Array;
    if (method === ZIP_METHOD_STORE) {
      if (compSize > remainingBudget || compSize !== uncompSize) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Stored ZIP entry "${validatedPath}" size mismatch or exceeds limit.`,
        );
      }
      uncompressed = compressed;
    } else {
      try {
        uncompressed = inflateRawSync(compressed, { maxOutputLength: remainingBudget });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ERR_BUFFER_TOO_LARGE") {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `ZIP entry "${validatedPath}" exceeds uncompressed limit (zip bomb rejected).`,
          );
        }
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Failed to inflate ZIP entry "${validatedPath}".`,
        );
      }
      if (uncompressed.byteLength > remainingBudget) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `ZIP entry "${validatedPath}" exceeds uncompressed limit (zip bomb rejected).`,
        );
      }
    }

    if (crc32Bytes(uncompressed) !== expectedCrc) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `ZIP CRC-32 checksum mismatch on "${validatedPath}".`,
      );
    }

    totalUncompressed += uncompressed.byteLength;
    if (totalUncompressed > MAX_SKILL_PACKAGE_BYTES) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Skill package exceeds ${MAX_SKILL_PACKAGE_BYTES} bytes total uncompressed.`,
      );
    }

    let contentUtf8: string;
    try {
      contentUtf8 = utf8Decoder.decode(uncompressed);
    } catch {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Skill file "${validatedPath}" contains binary / non-UTF-8 data (rejected).`,
      );
    }

    const utf8Check = validateStaticUtf8Content(contentUtf8, `Skill file "${validatedPath}"`);
    if (!utf8Check.ok) {
      throw new ThermiteError("VALIDATION_ERROR", utf8Check.error);
    }

    extracted.push({ path: validatedPath, contentUtf8 });
  }

  if (extracted.length === 0) {
    throw new ThermiteError("VALIDATION_ERROR", "ZIP archive contains no regular files.");
  }

  return finalizeSkillFiles(maybeStripCommonRootDir(extracted));
}

const BASE64_CLEAN_RE = /^[A-Za-z0-9+/=\r\n]+$/;

/** Decodes a bounded base64 `.zip` payload and validates it with `parseSkillZipBuffer`. */
export function parseSkillZipBase64(base64: string): ParsedSkillPackage {
  if (typeof base64 !== "string") {
    throw new ThermiteError("VALIDATION_ERROR", "zipBase64 must be a base64 string.");
  }
  const trimmed = base64.trim();
  const maxBase64Chars = Math.ceil((MAX_SKILL_ZIP_BYTES * 4) / 3) + 128;
  if (!trimmed || trimmed.length > maxBase64Chars || !BASE64_CLEAN_RE.test(trimmed)) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "zipBase64 is malformed or exceeds archive size cap.",
    );
  }
  const bytes = Buffer.from(trimmed, "base64");
  return parseSkillZipBuffer(bytes);
}
