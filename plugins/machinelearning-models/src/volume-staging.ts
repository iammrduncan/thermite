import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isValidSafeVolumeName } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import type {
  RuntimeArtifactInfo,
  RuntimeArtifactPrepareContext,
  RuntimeArtifactPrepareRequest,
  RuntimeArtifactPruneOptions,
  RuntimeArtifactPruneResult,
} from "@thermite/core/plugin";
import type { ArtifactManifestV1 } from "./cas-cache.ts";
import type { ModelFormat, ResolvedModelFile } from "./hf-client.ts";
import { assertSafeRelPath, assertValidSlug, TRUSTED_HF_CDN_HOSTS } from "./ssrf.ts";

export const DEFAULT_VOLUME_HELPER_IMAGE = "docker.io/library/node:22-alpine";

export type OciVolumeInfo = Readonly<{
  name: string;
  labels: Readonly<Record<string, string>>;
}>;

export const ML_VOLUME_DISCOVERY_FILTER: Readonly<Record<string, string>> = Object.freeze({
  "com.usethermite.artifact.provider": "machinelearning-models",
});

const VALID_MODEL_FORMATS: ReadonlySet<string> = new Set<ModelFormat>([
  "gguf",
  "safetensors",
  "mlx",
  "tffp6",
  "pickle_legacy",
  "mixed",
  "unknown",
]);

export function parseTrackedVolumeFromOci(
  vol: OciVolumeInfo,
  nowMs: number,
): TrackedVolumeRecord | null {
  const volumeName = vol.name?.trim();
  if (!volumeName || !isValidSafeVolumeName(volumeName)) return null;
  const labels = vol.labels ?? {};
  const provider = labels["com.usethermite.artifact.provider"]?.trim();
  const rawSlug = labels["com.usethermite.artifact.slug"]?.trim();
  if (!rawSlug) return null;
  if (provider && provider !== "machinelearning-models") return null;
  if (!provider && !rawSlug.startsWith("ml/")) return null;
  let slug: string;
  try {
    slug = assertValidSlug(rawSlug);
  } catch {
    return null;
  }
  const digest =
    labels["com.usethermite.artifact.digest"]?.trim() ||
    `sha256:${createHash("sha256").update(volumeName).digest("hex")}`;
  const rawSize = Number(labels["com.usethermite.artifact.sizeBytes"] ?? "0");
  const sizeBytes = Number.isFinite(rawSize) && rawSize >= 0 ? Math.round(rawSize) : 0;
  const rawFormat = labels["com.usethermite.artifact.format"]?.trim();
  const format: ModelFormat =
    rawFormat && VALID_MODEL_FORMATS.has(rawFormat) ? (rawFormat as ModelFormat) : "unknown";
  const revision = labels["com.usethermite.artifact.revision"]?.trim() || undefined;
  const hasPickleWeights = labels["com.usethermite.artifact.hasPickleWeights"] === "true";
  const rawVerifiedAt = labels["com.usethermite.artifact.verifiedAt"]?.trim();
  const verifiedAt =
    rawVerifiedAt && Number.isFinite(Date.parse(rawVerifiedAt))
      ? rawVerifiedAt
      : new Date(nowMs).toISOString();
  return {
    slug,
    volumeName,
    digest,
    ...(revision ? { revision } : {}),
    format,
    hasPickleWeights,
    sizeBytes,
    pinned: false,
    verifiedAt,
    lastUsedAt: nowMs,
  };
}

export type TrackedVolumeRecord = Readonly<{
  slug: string;
  volumeName: string;
  digest: string;
  revision?: string;
  format: ModelFormat;
  hasPickleWeights: boolean;
  sizeBytes: number;
  pinned: boolean;
  verifiedAt: string;
  lastUsedAt: number;
}>;

export type VolumeStageFileSpec = Readonly<{
  path: string;
  sizeBytes: number;
  sha256: string | null;
  directUrl?: string;
  inlineBase64?: string;
}>;

export type VolumeStageSpec = Readonly<{
  slug: string;
  digest: string;
  sourceKind: "huggingface" | "url";
  repoId?: string;
  sourceUrl?: string;
  revision?: string;
  commitSha?: string;
  format: ModelFormat;
  hasPickleWeights: boolean;
  requireSha256: boolean;
  helperImage?: string;
  useBrokerResolve?: boolean;
  controlUrl?: string;
  files: readonly VolumeStageFileSpec[];
}>;

export function volumeNameForDigest(digest: string): string {
  const raw = digest.startsWith("sha256:") ? digest.slice(7) : digest;
  const hex16 = /^[a-f0-9]{16,64}$/.test(raw)
    ? raw.slice(0, 16)
    : createHash("sha256").update(digest).digest("hex").slice(0, 16);
  const name = `thermite-art-ml-${hex16}`;
  if (!isValidSafeVolumeName(name)) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Generated volume name "${name}" failed validation.`,
    );
  }
  return name;
}

export function buildVolumeManifest(
  spec: VolumeStageSpec,
  verifiedFiles: readonly { path: string; sizeBytes: number; sha256: string }[],
  timestampIso: string,
): ArtifactManifestV1 {
  return {
    schemaVersion: 1,
    provider: "machinelearning-models",
    artifact: assertValidSlug(spec.slug),
    source: spec.sourceKind,
    ...(spec.repoId ? { repoId: spec.repoId } : {}),
    ...(spec.sourceUrl ? { sourceUrl: spec.sourceUrl } : {}),
    ...(spec.revision ? { revision: spec.revision } : {}),
    ...(spec.commitSha ? { commitSha: spec.commitSha } : {}),
    resolvedAt: timestampIso,
    verifiedAt: timestampIso,
    totalBytes: verifiedFiles.reduce((sum, f) => sum + f.sizeBytes, 0),
    files: verifiedFiles,
  };
}

/**
 * Zero-dep Node 22 staging script run inside an ephemeral helper container with:
 * - zero host bind mounts (only the target named volume at /stage:rw)
 * - prepToken delivered strictly via stdin JSON (never CLI argv or host files)
 * - strict path traversal rejection, streaming SHA-256 verification, atomic rename, 0444 manifest.json.
 */
export function buildVolumeHelperScript(): string {
  return `
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

const STAGE = "/stage";
const STAGING = path.join(STAGE, ".staging");
const ALLOWED = ${JSON.stringify(TRUSTED_HF_CDN_HOSTS)};
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function redact(s) {
  return String(s)
    .replace(/\\bhf_[A-Za-z0-9_-]{4,}\\b/g, "hf_[REDACTED]")
    .replace(/\\bthm_ml_[A-Za-z0-9._-]{4,}\\b/g, "thm_ml_[REDACTED]")
    .replace(/\\bBearer\\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "Bearer [REDACTED]");
}
function formatErr(e) {
  if (!e) return "unknown error";
  const msg = e.message ? String(e.message) : String(e);
  const c = e.cause;
  if (c) {
    const code = c.code ? String(c.code) : "";
    const cmsg = c.message ? String(c.message) : String(c);
    const detail = code && !cmsg.includes(code) ? code + ": " + cmsg : cmsg;
    if (detail && detail !== msg) return redact(msg + " (" + detail + ")");
  }
  return redact(msg);
}
function safeRel(p) {
  if (!p || p.startsWith("/") || p.includes("\\\\") || p.includes("\\0")) throw new Error("Unsafe path");
  const segs = p.split("/");
  if (segs.some((s) => !s || s === "." || s === "..")) throw new Error("Path traversal rejected");
  return segs.join("/");
}
function hostAllowed(host) {
  const h = host.toLowerCase().replace(/\\.$/, "");
  return ALLOWED.some((pat) => pat.startsWith("*.") ? h.endsWith(pat.slice(1)) && h.length > pat.length - 1 : h === pat);
}
async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
async function hashExistingFile(filePath) {
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha: hash.digest("hex"), bytes };
}
async function fetchWithValidatedRedirects(startUrl, enforceHfHosts) {
  let current = startUrl;
  for (let hop = 0; hop <= 6; hop++) {
    const u = new URL(current);
    if (u.protocol !== "https:") throw new Error("Only https downloads allowed");
    if (enforceHfHosts && !hostAllowed(u.hostname)) throw new Error("Untrusted host: " + u.hostname);
    const res = await fetch(current, { redirect: "manual" });
    const loc = res.headers.get("location");
    if (REDIRECTS.has(res.status) && loc) {
      if (res.body) res.body.cancel().catch(() => {});
      current = new URL(loc, current).toString();
      continue;
    }
    return res;
  }
  throw new Error("Too many redirects");
}
async function checkAlreadyVerified(cfg) {
  try {
    const mPath = path.join(STAGE, "manifest.json");
    const raw = JSON.parse(await fsp.readFile(mPath, "utf8"));
    if (!raw || raw.schemaVersion !== 1 || raw.artifact !== cfg.slug) return false;
    if (!Array.isArray(raw.files) || raw.files.length !== cfg.files.length) return false;
    const byPath = new Map(raw.files.map((x) => [x.path, x]));
    for (const f of cfg.files) {
      const rel = safeRel(f.path);
      const entry = byPath.get(rel);
      if (!entry) return false;
      if (f.sha256 && String(entry.sha256 || "").toLowerCase() !== f.sha256.toLowerCase()) return false;
      const st = await fsp.stat(path.join(STAGE, rel));
      if (!st.isFile()) return false;
      if (f.sizeBytes && st.size !== f.sizeBytes) return false;
    }
    return true;
  } catch {
    return false;
  }
}
async function main() {
  const cfg = await readStdin();
  const totalBytes = Number(cfg.totalBytes || cfg.files.reduce((s, x) => s + Number(x.sizeBytes || 0), 0));
  const emitProgress = (stage, done, rateBps) => {
    const parts = [
      "[prepare_runtime]",
      "stage=prepare_artifacts",
      "artifact=" + cfg.slug,
      "provider=machinelearning-models",
      "artifactStage=" + stage,
      "storageTarget=container_volume",
      "bytesDone=" + Math.max(0, Math.floor(done)),
      "bytesTotal=" + Math.max(0, Math.floor(totalBytes)),
    ];
    if (rateBps !== undefined && Number.isFinite(rateBps)) {
      parts.push("rateBps=" + Math.max(0, Math.floor(rateBps)));
    }
    if (cfg.digest) parts.push("digest=" + cfg.digest);
    process.stdout.write(parts.join(" ") + "\\n");
  };

  if (await checkAlreadyVerified(cfg)) {
    emitProgress("cached", totalBytes, 0);
    return;
  }

  await fsp.mkdir(STAGING, { recursive: true, mode: 0o700 });
  const verifiedFiles = new Array(cfg.files.length);
  const inFlightBytes = new Map();
  let completedBytes = 0;
  let networkBytes = 0;
  let lastReportAt = Date.now();
  let lastReportNetBytes = 0;
  const totalDoneNow = () => {
    let sum = completedBytes;
    for (const v of inFlightBytes.values()) sum += v;
    return sum;
  };
  const maybeReport = (force) => {
    const nowMs = Date.now();
    if (!force && nowMs - lastReportAt < 1500) return;
    const dtSec = Math.max(0.001, (nowMs - lastReportAt) / 1000);
    const rateBps = Math.max(0, (networkBytes - lastReportNetBytes) / dtSec);
    emitProgress("downloading", totalDoneNow(), rateBps);
    lastReportAt = nowMs;
    lastReportNetBytes = networkBytes;
  };

  async function processFile(i) {
    const f = cfg.files[i];
    const rel = safeRel(f.path);
    const part = path.join(STAGING, i + ".part");
    const finalPath = path.join(STAGE, rel);
    await fsp.mkdir(path.dirname(finalPath), { recursive: true, mode: 0o755 });

    // Resume-friendly per-file skip if already downloaded & verified on this volume.
    try {
      const existingStat = await fsp.stat(finalPath);
      if (existingStat.isFile() && (!f.sizeBytes || existingStat.size === f.sizeBytes)) {
        const existingHash = await hashExistingFile(finalPath);
        if (!f.sha256 || existingHash.sha === f.sha256.toLowerCase()) {
          completedBytes += existingHash.bytes;
          verifiedFiles[i] = { path: rel, sizeBytes: existingHash.bytes, sha256: existingHash.sha };
          maybeReport(false);
          return;
        }
      }
    } catch {}

    let downloadUrl = f.directUrl;
    let inlineBuf = f.inlineBase64 ? Buffer.from(f.inlineBase64, "base64") : null;
    if (!inlineBuf && cfg.useBrokerResolve && cfg.prepToken && cfg.controlUrl && cfg.repoId && cfg.commitSha) {
      const brokerRes = await fetch(cfg.controlUrl.replace(/\\/+$/, "") + "/v1/plugins/machinelearning-models/broker/resolve", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + cfg.prepToken },
        body: JSON.stringify({
          jobId: cfg.jobId,
          machineId: cfg.machineId || "",
          slug: cfg.slug,
          repoId: cfg.repoId,
          commitSha: cfg.commitSha,
          path: rel,
        }),
      });
      if (!brokerRes.ok) throw new Error("Broker resolve failed HTTP " + brokerRes.status);
      const b = await brokerRes.json();
      if (b.mode === "inline") inlineBuf = Buffer.from(b.contentBase64, "base64");
      else if (b.mode === "redirect") {
        const u = new URL(b.url);
        if (u.protocol !== "https:" || !hostAllowed(u.hostname)) throw new Error("Untrusted redirect host");
        downloadUrl = u.toString();
      } else throw new Error("Unknown broker mode");
    }

    const hash = crypto.createHash("sha256");
    let bytes = 0;
    inFlightBytes.set(i, 0);
    try {
      if (inlineBuf) {
        hash.update(inlineBuf);
        bytes = inlineBuf.byteLength;
        networkBytes += bytes;
        inFlightBytes.set(i, bytes);
        await fsp.writeFile(part, inlineBuf, { mode: 0o600 });
      } else {
        if (!downloadUrl) throw new Error("Missing download URL for " + rel);
        const res = await fetchWithValidatedRedirects(downloadUrl, cfg.sourceKind === "huggingface");
        if (!res.ok) throw new Error("Download failed HTTP " + res.status + " for " + rel);
        const fh = await fsp.open(part, "w", 0o600);
        try {
          for await (const chunk of res.body) {
            const buf = Buffer.from(chunk);
            hash.update(buf);
            await fh.write(buf, 0, buf.length);
            bytes += buf.length;
            networkBytes += buf.length;
            inFlightBytes.set(i, bytes);
            maybeReport(false);
          }
          await fh.sync();
        } finally {
          await fh.close();
        }
      }
      const sha = hash.digest("hex");
      if (f.sizeBytes && bytes !== f.sizeBytes) {
        await fsp.rm(part, { force: true });
        throw new Error("Size mismatch on " + rel + " (expected " + f.sizeBytes + ", got " + bytes + ")");
      }
      if (f.sha256 && sha !== f.sha256.toLowerCase()) {
        await fsp.rm(part, { force: true });
        throw new Error("SHA-256 mismatch on " + rel);
      }
      if (cfg.requireSha256 && !f.sha256 && !sha) {
        await fsp.rm(part, { force: true });
        throw new Error("Missing SHA-256 for " + rel);
      }
      await fsp.chmod(part, 0o444);
      await fsp.rename(part, finalPath);
      inFlightBytes.delete(i);
      completedBytes += bytes;
      verifiedFiles[i] = { path: rel, sizeBytes: bytes, sha256: sha };
      maybeReport(false);
    } catch (err) {
      inFlightBytes.delete(i);
      throw err;
    }
  }

  let cursor = 0;
  const concurrency = Math.max(1, Math.min(4, cfg.files.length));
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < cfg.files.length) {
        const idx = cursor++;
        await processFile(idx);
      }
    }),
  );
  maybeReport(true);
  await fsp.rm(STAGING, { recursive: true, force: true });
  const manifest = { ...cfg.manifestBase, verifiedAt: new Date().toISOString(), totalBytes: verifiedFiles.reduce((s, x) => s + x.sizeBytes, 0), files: verifiedFiles };
  const mPath = path.join(STAGE, "manifest.json");
  const mTmp = path.join(STAGE, ".manifest.json.tmp");
  await fsp.rm(mTmp, { force: true });
  await fsp.writeFile(mTmp, JSON.stringify(manifest, null, 2) + "\\n", { mode: 0o444 });
  await fsp.chmod(mTmp, 0o444);
  await fsp.rename(mTmp, mPath);
}
main().catch((e) => {
  process.stderr.write(formatErr(e) + "\\n");
  process.exit(1);
});
`.trim();
}

export async function stageArtifactIntoVolume(
  req: RuntimeArtifactPrepareRequest,
  ctx: RuntimeArtifactPrepareContext,
  spec: VolumeStageSpec,
  machineId?: string,
): Promise<{ volumeName: string; labels: Readonly<Record<string, string>>; totalBytes: number }> {
  if (!ctx.stageIntoVolume) {
    throw new ThermiteError(
      "INTERNAL",
      "Container volume staging (stageIntoVolume) is not available on this runner.",
    );
  }
  const volumeName = volumeNameForDigest(spec.digest);
  const validSlug = assertValidSlug(spec.slug);
  const safeFiles = spec.files.map((f) => ({
    ...f,
    path: assertSafeRelPath(f.path),
  }));
  const totalBytes = safeFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
  const nowIso = new Date().toISOString();

  const revisionLabel = (spec.commitSha ?? spec.revision)?.trim();
  const labels: Record<string, string> = {
    "thermite.managed": "true",
    "com.usethermite.artifact.provider": "machinelearning-models",
    "com.usethermite.artifact.slug": validSlug,
    "com.usethermite.artifact.digest": spec.digest,
    "com.usethermite.artifact.sizeBytes": String(totalBytes),
    "com.usethermite.artifact.format": spec.format,
    ...(revisionLabel ? { "com.usethermite.artifact.revision": revisionLabel } : {}),
    "com.usethermite.artifact.hasPickleWeights": spec.hasPickleWeights ? "true" : "false",
    "com.usethermite.artifact.verifiedAt": nowIso,
  };

  // Security invariant: prepToken is ONLY in stdinJson (and ONLY when useBrokerResolve is enabled), NEVER in argv or env!
  const useBrokerResolve = spec.useBrokerResolve === true;
  const effectiveControlUrl = spec.controlUrl ?? req.controlUrl;
  const stdinPayload = {
    jobId: req.jobId,
    machineId: machineId ?? "",
    slug: validSlug,
    digest: spec.digest,
    totalBytes,
    sourceKind: spec.sourceKind,
    repoId: spec.repoId,
    commitSha: spec.commitSha ?? spec.revision,
    useBrokerResolve,
    ...(useBrokerResolve && effectiveControlUrl ? { controlUrl: effectiveControlUrl } : {}),
    ...(useBrokerResolve && req.prepToken ? { prepToken: req.prepToken } : {}),
    requireSha256: spec.requireSha256,
    files: safeFiles,
    manifestBase: {
      schemaVersion: 1,
      provider: "machinelearning-models",
      artifact: validSlug,
      source: spec.sourceKind,
      ...(spec.repoId ? { repoId: spec.repoId } : {}),
      ...(spec.sourceUrl ? { sourceUrl: spec.sourceUrl } : {}),
      ...(spec.revision ? { revision: spec.revision } : {}),
      ...(spec.commitSha ? { commitSha: spec.commitSha } : {}),
      resolvedAt: nowIso,
    },
  };

  await ctx.stageIntoVolume({
    volumeName,
    labels,
    helperImage: spec.helperImage ?? DEFAULT_VOLUME_HELPER_IMAGE,
    argv: ["node", "-e", buildVolumeHelperScript()],
    stdinJson: JSON.stringify(stdinPayload),
  });

  return { volumeName, labels, totalBytes };
}

export function createVolumeInventory(opts?: { maxCacheGb?: number; now?: () => number }) {
  const GIB = 1024 * 1024 * 1024;
  const now = opts?.now ?? Date.now;
  let maxCacheGb = opts?.maxCacheGb ?? 200;
  const volumes = new Map<string, TrackedVolumeRecord>();
  const activeBySlug = new Map<string, number>();
  const activeByVolume = new Map<string, number>();

  function record(rec: TrackedVolumeRecord): void {
    if (!isValidSafeVolumeName(rec.volumeName)) {
      throw new ThermiteError("VALIDATION_ERROR", `Invalid volume name "${rec.volumeName}".`);
    }
    volumes.set(rec.slug, rec);
  }

  function hydrate(records: readonly TrackedVolumeRecord[]): number {
    let added = 0;
    for (const rec of records) {
      if (!isValidSafeVolumeName(rec.volumeName)) continue;
      if (!volumes.has(rec.slug)) {
        volumes.set(rec.slug, rec);
        added += 1;
      }
    }
    return added;
  }

  function get(slug: string): TrackedVolumeRecord | undefined {
    return volumes.get(slug);
  }

  function remove(slug: string): boolean {
    return volumes.delete(slug);
  }

  function acquireRef(slug: string, volumeName: string): () => Promise<void> {
    activeBySlug.set(slug, (activeBySlug.get(slug) ?? 0) + 1);
    activeByVolume.set(volumeName, (activeByVolume.get(volumeName) ?? 0) + 1);
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      const s = (activeBySlug.get(slug) ?? 1) - 1;
      if (s <= 0) activeBySlug.delete(slug);
      else activeBySlug.set(slug, s);
      const v = (activeByVolume.get(volumeName) ?? 1) - 1;
      if (v <= 0) activeByVolume.delete(volumeName);
      else activeByVolume.set(volumeName, v);
    };
  }

  function getActiveRefCount(slug: string): number {
    return activeBySlug.get(slug) ?? 0;
  }

  function listArtifacts(): readonly RuntimeArtifactInfo[] {
    return [...volumes.values()].map((v) => ({
      name: v.slug,
      kind: "volume" as const,
      sizeBytes: v.sizeBytes,
      available: true,
      provider: "machinelearning-models",
      source: "cached" as const,
      ...(v.revision ? { revision: v.revision } : {}),
      digest: v.digest,
      format: v.format,
      storageTarget: "container_volume" as const,
      storage: "container_volume" as const,
      managed: true,
      hasPickleWeights: v.hasPickleWeights,
      activeRuns: getActiveRefCount(v.slug),
      verifiedAt: v.verifiedAt,
      lastUsedAt: v.lastUsedAt,
      tags: [
        "volume",
        v.format,
        ...(v.pinned ? ["pinned"] : []),
        ...(v.hasPickleWeights ? ["pickle-warning"] : []),
      ],
    }));
  }

  function getCacheStats(): { usedBytes: number; limitBytes: number } {
    let usedBytes = 0;
    for (const v of volumes.values()) usedBytes += v.sizeBytes;
    return { usedBytes, limitBytes: maxCacheGb * GIB };
  }

  async function prune(
    removeVolume: ((volumeName: string) => Promise<void>) | undefined,
    pruneOpts?: RuntimeArtifactPruneOptions,
  ): Promise<RuntimeArtifactPruneResult> {
    if (pruneOpts?.maxCacheGb !== undefined && Number.isFinite(pruneOpts.maxCacheGb)) {
      maxCacheGb = Math.max(0, pruneOpts.maxCacheGb);
    }
    const maxBytes = maxCacheGb * GIB;
    const sorted = [...volumes.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    let currentBytes = sorted.reduce((s, v) => s + v.sizeBytes, 0);
    const prunedRefs: string[] = [];
    const skippedActiveRefs: string[] = [];
    let reclaimedBytes = 0;

    for (const rec of sorted) {
      const target = pruneOpts?.slug
        ? rec.slug === pruneOpts.slug
        : pruneOpts?.all
          ? !rec.pinned
          : !rec.pinned && currentBytes > maxBytes;
      if (!target) continue;
      if (getActiveRefCount(rec.slug) > 0 || (activeByVolume.get(rec.volumeName) ?? 0) > 0) {
        skippedActiveRefs.push(rec.slug);
        continue;
      }
      if (removeVolume) await removeVolume(rec.volumeName);
      volumes.delete(rec.slug);
      currentBytes = Math.max(0, currentBytes - rec.sizeBytes);
      reclaimedBytes += rec.sizeBytes;
      prunedRefs.push(rec.slug);
    }

    return {
      reclaimedBytes,
      cacheUsedBytes: getCacheStats().usedBytes,
      prunedRefs,
      ...(skippedActiveRefs.length > 0 ? { skippedActiveRefs } : {}),
    };
  }

  return {
    now,
    record,
    hydrate,
    get,
    remove,
    acquireRef,
    getActiveRefCount,
    listArtifacts,
    getCacheStats,
    prune,
  };
}

export type PendingVolumeStagingEntry = Readonly<{
  slug: string;
  digest?: string;
  startedAt: string;
}>;

export async function readVolumeStagingJournal(
  journalPath: string,
): Promise<Map<string, PendingVolumeStagingEntry>> {
  const out = new Map<string, PendingVolumeStagingEntry>();
  let raw: string;
  try {
    raw = await readFile(journalPath, "utf8");
  } catch {
    return out;
  }
  try {
    const parsed = JSON.parse(raw) as {
      schemaVersion?: unknown;
      pending?: Record<string, unknown>;
    };
    if (parsed?.schemaVersion !== 1 || !parsed.pending || typeof parsed.pending !== "object") {
      return out;
    }
    for (const [volName, val] of Object.entries(parsed.pending)) {
      if (!isValidSafeVolumeName(volName) || !val || typeof val !== "object") continue;
      const obj = val as Record<string, unknown>;
      const rawSlug = typeof obj.slug === "string" ? obj.slug.trim() : "";
      if (!rawSlug) continue;
      let slug: string;
      try {
        slug = assertValidSlug(rawSlug);
      } catch {
        continue;
      }
      const digest =
        typeof obj.digest === "string" && obj.digest.trim() ? obj.digest.trim() : undefined;
      const startedAt =
        typeof obj.startedAt === "string" && Number.isFinite(Date.parse(obj.startedAt))
          ? obj.startedAt
          : new Date().toISOString();
      out.set(volName, { slug, ...(digest ? { digest } : {}), startedAt });
    }
  } catch {
    // Ignore malformed journal rather than blocking runner startup.
  }
  return out;
}

export async function writeVolumeStagingJournal(
  journalPath: string,
  entries: ReadonlyMap<string, PendingVolumeStagingEntry>,
): Promise<void> {
  if (entries.size === 0) {
    await rm(journalPath, { force: true }).catch(() => undefined);
    return;
  }
  await mkdir(dirname(journalPath), { recursive: true });
  const pending: Record<string, PendingVolumeStagingEntry> = {};
  for (const [volName, entry] of entries.entries()) {
    if (!isValidSafeVolumeName(volName)) continue;
    pending[volName] = entry;
  }
  const tmpPath = `${journalPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify({ schemaVersion: 1, pending }, null, 2)}\n`, {
    mode: 0o600,
  });
  await rename(tmpPath, journalPath);
}

export type VolumeInventory = ReturnType<typeof createVolumeInventory>;
export type { ResolvedModelFile };
