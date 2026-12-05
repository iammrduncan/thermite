import { createHash, randomBytes } from "node:crypto";
import { createReadStream, constants as fsConstants } from "node:fs";
import {
  chmod,
  copyFile,
  link,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { ThermiteError } from "@thermite/core/errors";
import type {
  RuntimeArtifactInfo,
  RuntimeArtifactPruneOptions,
  RuntimeArtifactPruneResult,
} from "@thermite/core/plugin";
import { type ModelFormat, SHA256_HEX_RE } from "./hf-client.ts";
import { assertSafeRelPath, assertValidSlug } from "./ssrf.ts";

export type ArtifactManifestFile = Readonly<{
  path: string;
  sizeBytes: number;
  sha256: string;
}>;

export type ArtifactManifestV1 = Readonly<{
  schemaVersion: 1;
  provider: "machinelearning-models";
  artifact: string;
  source: "huggingface" | "url" | "local";
  repoId?: string;
  sourceUrl?: string;
  revision?: string;
  commitSha?: string;
  resolvedAt: string;
  verifiedAt: string;
  totalBytes: number;
  files: readonly ArtifactManifestFile[];
}>;

export type CasSnapshotEntry = Readonly<{
  slug: string;
  digest: string;
  revision?: string;
  repoId?: string;
  sourceUrl?: string;
  sourceKind: "huggingface" | "url";
  format: ModelFormat;
  hasPickleWeights: boolean;
  sizeBytes: number;
  files: readonly ArtifactManifestFile[];
  snapshotRelPath: string;
  pinned: boolean;
  lastUsedAt: number;
  verifiedAt: string;
}>;

type CasIndexFile = {
  version: 1;
  entries: Record<string, CasSnapshotEntry>;
};

export type CasCacheOptions = Readonly<{
  cacheDir: string;
  maxCacheGb?: number;
  minFreeDiskGb?: number;
  now?: () => number;
}>;

const GIB = 1024 * 1024 * 1024;
const DEFAULT_MAX_CACHE_GB = 200;
const DEFAULT_MIN_FREE_DISK_GB = 10;

function safeSlugDirName(slug: string): string {
  const valid = assertValidSlug(slug);
  return valid.replaceAll("/", "__");
}

function digestShortHex(digest: string): string {
  const clean = digest.startsWith("sha256:") ? digest.slice(7) : digest;
  if (!/^[a-f0-9]{16,64}$/.test(clean)) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid artifact digest "${digest}".`);
  }
  return clean.slice(0, 16);
}

async function computeFileSha256(filePath: string): Promise<{ sha256: string; sizeBytes: number }> {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  await new Promise<void>((resolveOk, reject) => {
    const rs = createReadStream(filePath);
    rs.on("data", (chunk: string | Buffer) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      sizeBytes += buf.length;
      hash.update(buf);
    });
    rs.on("end", resolveOk);
    rs.on("error", reject);
  });
  return { sha256: hash.digest("hex"), sizeBytes };
}

async function makeTreeWritable(targetPath: string): Promise<void> {
  const st = await stat(targetPath).catch(() => null);
  if (!st) return;
  if (st.isDirectory()) {
    await chmod(targetPath, 0o755).catch(() => undefined);
    const items = await readdir(targetPath).catch(() => []);
    for (const item of items) {
      await makeTreeWritable(join(targetPath, item));
    }
  } else {
    await chmod(targetPath, 0o644).catch(() => undefined);
  }
}

async function lockTreeReadOnly(targetPath: string): Promise<void> {
  const st = await stat(targetPath).catch(() => null);
  if (!st) return;
  if (st.isDirectory()) {
    const items = await readdir(targetPath).catch(() => []);
    for (const item of items) {
      await lockTreeReadOnly(join(targetPath, item));
    }
    await chmod(targetPath, 0o555).catch(() => undefined);
  } else {
    await chmod(targetPath, 0o444).catch(() => undefined);
  }
}

export function createCasCache(opts: CasCacheOptions) {
  const rootDir = resolve(opts.cacheDir);
  const blobsDir = join(rootDir, "blobs", "sha256");
  const stagingDir = join(rootDir, "staging");
  const snapshotsDir = join(rootDir, "snapshots");
  const indexPath = join(rootDir, "index.json");
  const now = opts.now ?? Date.now;
  let maxCacheGb = opts.maxCacheGb ?? DEFAULT_MAX_CACHE_GB;
  const minFreeDiskGb = opts.minFreeDiskGb ?? DEFAULT_MIN_FREE_DISK_GB;

  const activeBySlug = new Map<string, number>();
  const activeByDigest = new Map<string, number>();
  let rootRealCache: string | null = null;
  let indexCache: CasIndexFile | null = null;

  async function ensureDirs(): Promise<string> {
    await mkdir(blobsDir, { recursive: true, mode: 0o755 });
    await mkdir(stagingDir, { recursive: true, mode: 0o700 });
    await mkdir(snapshotsDir, { recursive: true, mode: 0o755 });
    if (!rootRealCache) rootRealCache = await realpath(rootDir);
    return rootRealCache;
  }

  async function assertConfined(targetPath: string): Promise<string> {
    const rootReal = await ensureDirs();
    const resolved = resolve(targetPath);
    if (resolved !== rootReal && !resolved.startsWith(`${rootReal}${sep}`)) {
      throw new ThermiteError("VALIDATION_ERROR", "Cache path escapes artifact cache root.");
    }
    return resolved;
  }

  async function loadIndex(): Promise<CasIndexFile> {
    if (indexCache) return indexCache;
    await ensureDirs();
    try {
      const raw = await readFile(indexPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<CasIndexFile>;
      indexCache = {
        version: 1,
        entries: parsed.entries && typeof parsed.entries === "object" ? parsed.entries : {},
      };
    } catch {
      indexCache = { version: 1, entries: {} };
    }
    return indexCache;
  }

  async function saveIndex(idx: CasIndexFile): Promise<void> {
    await ensureDirs();
    const tmp = join(stagingDir, `index-${randomBytes(6).toString("hex")}.tmp`);
    await writeFile(tmp, JSON.stringify(idx, null, 2), { mode: 0o600 });
    await rename(tmp, indexPath);
    indexCache = idx;
  }

  function blobPathFor(sha256: string): string {
    const hex = sha256.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(hex)) {
      throw new ThermiteError("VALIDATION_ERROR", `Invalid SHA-256 blob digest "${sha256}".`);
    }
    return join(blobsDir, hex.slice(0, 2), hex);
  }

  async function hasBlob(sha256: string): Promise<boolean> {
    try {
      const p = blobPathFor(sha256);
      const st = await stat(p);
      return st.isFile();
    } catch {
      return false;
    }
  }

  async function commitBlobFromPart(partPath: string, sha256: string): Promise<string> {
    await ensureDirs();
    const hex = sha256.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(hex)) {
      await rm(partPath, { force: true });
      throw new ThermiteError("VALIDATION_ERROR", "Cannot commit blob without valid SHA-256.");
    }
    const dest = await assertConfined(blobPathFor(hex));
    await mkdir(dirname(dest), { recursive: true, mode: 0o755 });
    if (await hasBlob(hex)) {
      await rm(partPath, { force: true });
      return dest;
    }
    await chmod(partPath, 0o444).catch(() => undefined);
    await rename(partPath, dest);
    return dest;
  }

  async function materializeFile(blobPath: string, destPath: string): Promise<void> {
    await mkdir(dirname(destPath), { recursive: true, mode: 0o755 });
    // Reflink (CoW) -> Hardlink -> Copy fallback (never host-absolute symlinks).
    try {
      await copyFile(blobPath, destPath, fsConstants.COPYFILE_FICLONE | fsConstants.COPYFILE_EXCL);
    } catch {
      try {
        await link(blobPath, destPath);
      } catch {
        await copyFile(blobPath, destPath);
      }
    }
    await chmod(destPath, 0o444).catch(() => undefined);
  }

  async function checkFreeDiskSpace(requiredBytes: number): Promise<void> {
    await ensureDirs();
    const minBytes = Math.max(0, minFreeDiskGb) * GIB;
    if (minBytes === 0 && requiredBytes === 0) return;
    const stats = await statfs(rootDir).catch(() => null);
    if (!stats) return;
    const availBytes = Number(stats.bavail) * Number(stats.bsize);
    if (Number.isFinite(availBytes) && availBytes < requiredBytes + minBytes) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Insufficient free disk space on runner: need ${Math.ceil((requiredBytes + minBytes) / GIB)} GiB free (including ${minFreeDiskGb} GiB floor), have ${Math.floor(availBytes / GIB)} GiB.`,
      );
    }
  }

  async function materializeSnapshot(
    spec: Readonly<{
      slug: string;
      digest: string;
      sourceKind: "huggingface" | "url";
      repoId?: string;
      sourceUrl?: string;
      revision?: string;
      commitSha?: string;
      format: ModelFormat;
      hasPickleWeights: boolean;
      pinned?: boolean;
      resolvedAt?: string;
      files: readonly ArtifactManifestFile[];
    }>,
  ): Promise<{ hostPath: string; entry: CasSnapshotEntry }> {
    await ensureDirs();
    const validSlug = assertValidSlug(spec.slug);
    const short = digestShortHex(spec.digest);
    const relPath = join(safeSlugDirName(validSlug), short);
    const finalDir = await assertConfined(join(snapshotsDir, relPath));
    const verifiedAt = new Date(now()).toISOString();

    const existingStat = await stat(finalDir).catch(() => null);
    if (!existingStat?.isDirectory()) {
      const tmpDir = await assertConfined(
        join(
          snapshotsDir,
          `${safeSlugDirName(validSlug)}-${short}.tmp-${randomBytes(5).toString("hex")}`,
        ),
      );
      await mkdir(tmpDir, { recursive: true, mode: 0o755 });
      try {
        for (const f of spec.files) {
          const safeRel = assertSafeRelPath(f.path);
          const blob = blobPathFor(f.sha256);
          const targetFile = await assertConfined(join(tmpDir, safeRel));
          await materializeFile(blob, targetFile);
        }
        const manifest: ArtifactManifestV1 = {
          schemaVersion: 1,
          provider: "machinelearning-models",
          artifact: validSlug,
          source: spec.sourceKind,
          ...(spec.repoId ? { repoId: spec.repoId } : {}),
          ...(spec.sourceUrl ? { sourceUrl: spec.sourceUrl } : {}),
          ...(spec.revision ? { revision: spec.revision } : {}),
          ...(spec.commitSha ? { commitSha: spec.commitSha } : {}),
          resolvedAt: spec.resolvedAt ?? verifiedAt,
          verifiedAt,
          totalBytes: spec.files.reduce((sum, f) => sum + f.sizeBytes, 0),
          files: spec.files,
        };
        const manifestPath = join(tmpDir, "manifest.json");
        await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o444 });
        await chmod(manifestPath, 0o444).catch(() => undefined);
        await mkdir(dirname(finalDir), { recursive: true, mode: 0o755 });
        try {
          await rename(tmpDir, finalDir);
          await lockTreeReadOnly(finalDir);
        } catch {
          // Another concurrent staging may have committed the exact immutable snapshot.
          const after = await stat(finalDir).catch(() => null);
          if (!after?.isDirectory())
            throw new ThermiteError("INTERNAL", "Failed to commit snapshot.");
          await makeTreeWritable(tmpDir);
          await rm(tmpDir, { recursive: true, force: true });
        }
      } catch (err) {
        await makeTreeWritable(tmpDir).catch(() => undefined);
        await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }
    }

    const totalBytes = spec.files.reduce((sum, f) => sum + f.sizeBytes, 0);
    const entry: CasSnapshotEntry = {
      slug: validSlug,
      digest: spec.digest,
      ...(spec.revision ? { revision: spec.revision } : {}),
      ...(spec.repoId ? { repoId: spec.repoId } : {}),
      ...(spec.sourceUrl ? { sourceUrl: spec.sourceUrl } : {}),
      sourceKind: spec.sourceKind,
      format: spec.format,
      hasPickleWeights: spec.hasPickleWeights,
      sizeBytes: totalBytes,
      files: spec.files,
      snapshotRelPath: relPath,
      pinned: spec.pinned ?? false,
      lastUsedAt: now(),
      verifiedAt,
    };

    const idx = await loadIndex();
    idx.entries[validSlug] = entry;
    await saveIndex(idx);
    return { hostPath: finalDir, entry };
  }

  function acquireRef(slug: string, digest?: string): () => Promise<void> {
    activeBySlug.set(slug, (activeBySlug.get(slug) ?? 0) + 1);
    if (digest) activeByDigest.set(digest, (activeByDigest.get(digest) ?? 0) + 1);
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      const nextSlug = (activeBySlug.get(slug) ?? 1) - 1;
      if (nextSlug <= 0) activeBySlug.delete(slug);
      else activeBySlug.set(slug, nextSlug);
      if (digest) {
        const nextDig = (activeByDigest.get(digest) ?? 1) - 1;
        if (nextDig <= 0) activeByDigest.delete(digest);
        else activeByDigest.set(digest, nextDig);
      }
    };
  }

  function getActiveRefCount(slug: string): number {
    return activeBySlug.get(slug) ?? 0;
  }

  async function getSnapshot(
    slug: string,
  ): Promise<{ entry: CasSnapshotEntry; hostPath: string } | null> {
    const idx = await loadIndex();
    const entry = idx.entries[slug];
    if (!entry) return null;
    const hostPath = await assertConfined(join(snapshotsDir, entry.snapshotRelPath));
    const st = await stat(hostPath).catch(() => null);
    if (!st?.isDirectory()) return null;
    return { entry, hostPath };
  }

  async function touchSnapshot(slug: string): Promise<void> {
    const idx = await loadIndex();
    const entry = idx.entries[slug];
    if (!entry) return;
    idx.entries[slug] = { ...entry, lastUsedAt: now() };
    await saveIndex(idx);
  }

  async function verifySnapshot(
    slug: string,
  ): Promise<{ ok: boolean; checkedFiles: number; detail?: string }> {
    const found = await getSnapshot(slug);
    if (!found) return { ok: false, checkedFiles: 0, detail: `Snapshot "${slug}" not cached.` };
    const manifestPath = join(found.hostPath, "manifest.json");
    let manifest: ArtifactManifestV1;
    try {
      manifest = JSON.parse(await readFile(manifestPath, "utf8")) as ArtifactManifestV1;
    } catch {
      return { ok: false, checkedFiles: 0, detail: "Missing or invalid manifest.json." };
    }
    let checked = 0;
    for (const file of manifest.files ?? []) {
      const safeRel = assertSafeRelPath(file.path);
      const fullPath = await assertConfined(join(found.hostPath, safeRel));
      const actual = await computeFileSha256(fullPath).catch(() => null);
      if (!actual)
        return { ok: false, checkedFiles: checked, detail: `Missing file "${safeRel}".` };
      if (actual.sizeBytes !== file.sizeBytes || actual.sha256 !== file.sha256) {
        return {
          ok: false,
          checkedFiles: checked,
          detail: `Checksum mismatch on "${safeRel}".`,
        };
      }
      checked += 1;
    }
    return { ok: true, checkedFiles: checked };
  }

  async function gcUnreferencedBlobs(idx: CasIndexFile): Promise<number> {
    const referenced = new Set<string>();
    for (const entry of Object.values(idx.entries)) {
      for (const f of entry.files) referenced.add(f.sha256.toLowerCase());
    }
    let reclaimed = 0;
    const shards = await readdir(blobsDir).catch(() => []);
    for (const shard of shards) {
      const shardDir = join(blobsDir, shard);
      const files = await readdir(shardDir).catch(() => []);
      for (const hex of files) {
        if (referenced.has(hex.toLowerCase())) continue;
        const full = join(shardDir, hex);
        const st = await stat(full).catch(() => null);
        await chmod(full, 0o644).catch(() => undefined);
        await rm(full, { force: true }).catch(() => undefined);
        if (st?.isFile()) reclaimed += st.size;
      }
    }
    return reclaimed;
  }

  async function prune(
    pruneOpts?: RuntimeArtifactPruneOptions,
  ): Promise<RuntimeArtifactPruneResult> {
    const idx = await loadIndex();
    if (pruneOpts?.maxCacheGb !== undefined && Number.isFinite(pruneOpts.maxCacheGb)) {
      maxCacheGb = Math.max(0, pruneOpts.maxCacheGb);
    }
    const maxBytes = maxCacheGb * GIB;
    const entries = Object.values(idx.entries).sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    let currentBytes = entries.reduce((sum, e) => sum + e.sizeBytes, 0);
    const prunedRefs: string[] = [];
    const skippedActiveRefs: string[] = [];
    let reclaimedBytes = 0;

    const shouldConsider = (e: CasSnapshotEntry): boolean => {
      if (pruneOpts?.slug) return e.slug === pruneOpts.slug;
      if (pruneOpts?.all) return !e.pinned;
      return !e.pinned && currentBytes > maxBytes;
    };

    for (const entry of entries) {
      if (!shouldConsider(entry)) continue;
      if (getActiveRefCount(entry.slug) > 0 || (activeByDigest.get(entry.digest) ?? 0) > 0) {
        skippedActiveRefs.push(entry.slug);
        continue;
      }
      const snapPath = await assertConfined(join(snapshotsDir, entry.snapshotRelPath));
      await makeTreeWritable(snapPath);
      await rm(snapPath, { recursive: true, force: true });
      delete idx.entries[entry.slug];
      currentBytes = Math.max(0, currentBytes - entry.sizeBytes);
      reclaimedBytes += entry.sizeBytes;
      prunedRefs.push(entry.slug);
    }

    await saveIndex(idx);
    const blobReclaimed = await gcUnreferencedBlobs(idx);
    reclaimedBytes = Math.max(reclaimedBytes, blobReclaimed);
    const remainingBytes = Object.values(idx.entries).reduce((sum, e) => sum + e.sizeBytes, 0);

    return {
      reclaimedBytes,
      cacheUsedBytes: remainingBytes,
      prunedRefs,
      ...(skippedActiveRefs.length > 0 ? { skippedActiveRefs } : {}),
    };
  }

  async function listCachedArtifacts(): Promise<readonly RuntimeArtifactInfo[]> {
    const idx = await loadIndex();
    return Object.values(idx.entries).map((e) => ({
      name: e.slug,
      kind: "dir" as const,
      sizeBytes: e.sizeBytes,
      available: true,
      provider: "machinelearning-models",
      source: "cached" as const,
      ...(e.revision ? { revision: e.revision } : {}),
      digest: e.digest,
      format: e.format,
      storageTarget: "runner_host" as const,
      storage: "runner_host" as const,
      managed: true,
      hasPickleWeights: e.hasPickleWeights,
      activeRuns: getActiveRefCount(e.slug),
      verifiedAt: e.verifiedAt,
      lastUsedAt: e.lastUsedAt,
      tags: [
        e.sourceKind,
        e.format,
        ...(e.pinned ? ["pinned"] : []),
        ...(e.hasPickleWeights ? ["pickle-warning"] : []),
      ],
    }));
  }

  async function getCacheStats(): Promise<{ usedBytes: number; limitBytes: number }> {
    const idx = await loadIndex();
    const usedBytes = Object.values(idx.entries).reduce((sum, e) => sum + e.sizeBytes, 0);
    return { usedBytes, limitBytes: maxCacheGb * GIB };
  }

  function makeStagingPartPath(jobId: string, relPath: string): string {
    const key = createHash("sha256").update(`${jobId}:${relPath}`).digest("hex").slice(0, 20);
    return join(stagingDir, `${key}.part`);
  }

  return {
    rootDir,
    ensureDirs,
    hasBlob,
    blobPathFor,
    commitBlobFromPart,
    checkFreeDiskSpace,
    materializeSnapshot,
    getSnapshot,
    touchSnapshot,
    verifySnapshot,
    acquireRef,
    getActiveRefCount,
    prune,
    listCachedArtifacts,
    getCacheStats,
    makeStagingPartPath,
  };
}

export type CasCache = ReturnType<typeof createCasCache>;
