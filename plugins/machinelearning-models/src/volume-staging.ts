import { createHash } from "node:crypto";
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

export const DEFAULT_VOLUME_HELPER_IMAGE = "node:22-alpine";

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

function redact(s) {
  return String(s)
    .replace(/\\bhf_[A-Za-z0-9_-]{4,}\\b/g, "hf_[REDACTED]")
    .replace(/\\bthm_ml_[A-Za-z0-9._-]{4,}\\b/g, "thm_ml_[REDACTED]")
    .replace(/\\bBearer\\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "Bearer [REDACTED]");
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
async function main() {
  const cfg = await readStdin();
  await fsp.mkdir(STAGING, { recursive: true, mode: 0o700 });
  const verifiedFiles = [];
  for (let i = 0; i < cfg.files.length; i++) {
    const f = cfg.files[i];
    const rel = safeRel(f.path);
    const part = path.join(STAGING, i + ".part");
    const finalPath = path.join(STAGE, rel);
    await fsp.mkdir(path.dirname(finalPath), { recursive: true, mode: 0o755 });

    let downloadUrl = f.directUrl;
    let inlineBuf = null;
    if (cfg.prepToken && cfg.controlUrl && cfg.repoId && cfg.commitSha) {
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
    if (inlineBuf) {
      hash.update(inlineBuf);
      bytes = inlineBuf.byteLength;
      await fsp.writeFile(part, inlineBuf, { mode: 0o600 });
    } else {
      if (!downloadUrl) throw new Error("Missing download URL for " + rel);
      const res = await fetch(downloadUrl, { redirect: "follow" });
      if (!res.ok) throw new Error("Download failed HTTP " + res.status);
      const fh = await fsp.open(part, "w", 0o600);
      try {
        for await (const chunk of res.body) {
          const buf = Buffer.from(chunk);
          hash.update(buf);
          await fh.write(buf, 0, buf.length);
          bytes += buf.length;
        }
        await fh.sync();
      } finally {
        await fh.close();
      }
    }
    const sha = hash.digest("hex");
    if (f.sizeBytes && bytes !== f.sizeBytes) {
      await fsp.rm(part, { force: true });
      throw new Error("Size mismatch on " + rel);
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
    verifiedFiles.push({ path: rel, sizeBytes: bytes, sha256: sha });
  }
  await fsp.rm(STAGING, { recursive: true, force: true });
  const manifest = { ...cfg.manifestBase, verifiedAt: new Date().toISOString(), totalBytes: verifiedFiles.reduce((s, x) => s + x.sizeBytes, 0), files: verifiedFiles };
  const mPath = path.join(STAGE, "manifest.json");
  await fsp.writeFile(mPath, JSON.stringify(manifest, null, 2) + "\\n", { mode: 0o444 });
  await fsp.chmod(mPath, 0o444);
}
main().catch((e) => {
  process.stderr.write(redact(e && e.message ? e.message : String(e)) + "\\n");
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

  const labels: Record<string, string> = {
    "com.usethermite.artifact.provider": "machinelearning-models",
    "com.usethermite.artifact.slug": validSlug,
    "com.usethermite.artifact.digest": spec.digest,
    "com.usethermite.artifact.sizeBytes": String(totalBytes),
  };

  // Security invariant: prepToken is ONLY in stdinJson, NEVER in argv or env!
  const stdinPayload = {
    jobId: req.jobId,
    machineId: machineId ?? "",
    slug: validSlug,
    repoId: spec.repoId,
    commitSha: spec.commitSha ?? spec.revision,
    controlUrl: req.controlUrl,
    prepToken: req.prepToken,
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

  function get(slug: string): TrackedVolumeRecord | undefined {
    return volumes.get(slug);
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
    get,
    acquireRef,
    getActiveRefCount,
    listArtifacts,
    getCacheStats,
    prune,
  };
}

export type VolumeInventory = ReturnType<typeof createVolumeInventory>;
export type { ResolvedModelFile };
