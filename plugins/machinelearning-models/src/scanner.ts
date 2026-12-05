import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import type { RuntimeArtifactInfo } from "@thermite/core/plugin";
import { COMMIT_SHA_RE, detectModelFormat } from "./hf-client.ts";

export const MAX_SCAN_DEPTH = 4;
export const MAX_SCAN_ENTRIES = 5_000;
export const MAX_SCANNED_ARTIFACTS = 200;

export type ResolvedLocalArtifact = Readonly<{
  hostPath: string;
  kind: "file" | "dir";
}>;

export type LocalScanOptions = Readonly<{
  scanRoots: readonly string[];
  includeDefaultHfHome?: boolean;
  includeDefaultOllama?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  homeDir?: string;
  maxDepth?: number;
  maxEntries?: number;
}>;

export type LocalScanResult = Readonly<{
  artifacts: readonly RuntimeArtifactInfo[];
  resolvedPaths: ReadonlyMap<string, ResolvedLocalArtifact>;
  scannedEntries: number;
  truncated: boolean;
}>;

const WEIGHT_FILE_RE = /\.(?:gguf|safetensors|tffp6|bin|pt|pth|pkl|ckpt)$/i;
const STANDALONE_FILE_RE = /\.(?:gguf|tffp6)$/i;

function isInsideRoot(targetReal: string, rootReal: string): boolean {
  return targetReal === rootReal || targetReal.startsWith(`${rootReal}${sep}`);
}

function makeLocalSlug(raw: string, used: Set<string>): string {
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 96);
  const base = `ml/local/${clean || "model"}`;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`.slice(0, 127);
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  return base;
}

async function resolveConfined(candidatePath: string, rootReal: string): Promise<string | null> {
  try {
    const st = await lstat(candidatePath);
    if (st.isSymbolicLink()) {
      const targetReal = await realpath(candidatePath);
      return isInsideRoot(targetReal, rootReal) ? targetReal : null;
    }
    const resolved = await realpath(candidatePath);
    return isInsideRoot(resolved, rootReal) ? resolved : null;
  } catch {
    return null;
  }
}

async function inspectDirWeights(
  dirPath: string,
  rootReal: string,
): Promise<Readonly<{ files: string[]; totalBytes: number; hasConfig: boolean }>> {
  const files: string[] = [];
  let totalBytes = 0;
  let hasConfig = false;
  let entries: string[];
  try {
    entries = await readdir(dirPath);
  } catch {
    return { files, totalBytes, hasConfig };
  }
  for (const name of entries) {
    const full = join(dirPath, name);
    const confined = await resolveConfined(full, rootReal);
    if (!confined) continue;
    try {
      const st = await lstat(confined);
      if (!st.isFile()) continue;
      if (name === "config.json" || name === "model.safetensors.index.json") hasConfig = true;
      if (WEIGHT_FILE_RE.test(name)) {
        files.push(name);
        totalBytes += st.size;
      }
    } catch {
      // ignore unreadable entry
    }
  }
  return { files, totalBytes, hasConfig };
}

async function scanOllamaManifests(
  ollamaRoot: string,
  rootReal: string,
  usedSlugs: Set<string>,
  artifacts: RuntimeArtifactInfo[],
  resolvedPaths: Map<string, ResolvedLocalArtifact>,
  budget: { entries: number; maxEntries: number; truncated: boolean },
): Promise<void> {
  const manifestsDir = join(ollamaRoot, "manifests");
  const blobsDir = join(ollamaRoot, "blobs");
  const manifestsReal = await resolveConfined(manifestsDir, rootReal);
  const blobsReal = await resolveConfined(blobsDir, rootReal);
  if (!manifestsReal || !blobsReal) return;

  const walkManifest = async (dir: string, depth: number, relParts: string[]): Promise<void> => {
    if (depth > MAX_SCAN_DEPTH || budget.entries >= budget.maxEntries) {
      if (budget.entries >= budget.maxEntries) budget.truncated = true;
      return;
    }
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (budget.entries >= budget.maxEntries || artifacts.length >= MAX_SCANNED_ARTIFACTS) {
        budget.truncated = true;
        return;
      }
      budget.entries += 1;
      const full = join(dir, name);
      const confined = await resolveConfined(full, rootReal);
      if (!confined) continue;
      const st = await lstat(confined).catch(() => null);
      if (!st) continue;
      if (st.isDirectory()) {
        await walkManifest(confined, depth + 1, [...relParts, name]);
      } else if (st.isFile() && st.size <= 256 * 1024) {
        try {
          const parsed = JSON.parse(await readFile(confined, "utf8")) as {
            layers?: Array<{ mediaType?: string; digest?: string; size?: number }>;
          };
          const modelLayer = parsed.layers?.find(
            (l) =>
              typeof l.digest === "string" &&
              l.digest.startsWith("sha256:") &&
              (l.mediaType?.includes("model") || (l.size ?? 0) > 1024),
          );
          if (!modelLayer?.digest) continue;
          const blobFile = join(blobsReal, modelLayer.digest.replace(":", "-"));
          const confinedBlob = await resolveConfined(blobFile, rootReal);
          if (!confinedBlob) continue;
          const blobSt = await lstat(confinedBlob).catch(() => null);
          if (!blobSt?.isFile()) continue;
          const modelLabel = relParts.slice(-2).concat(name).join("-");
          const slug = makeLocalSlug(`ollama-${modelLabel}`, usedSlugs);
          artifacts.push({
            name: slug,
            kind: "file",
            sizeBytes: blobSt.size,
            available: true,
            provider: "machinelearning-models",
            source: "local",
            digest: modelLayer.digest,
            format: "gguf",
            storageTarget: "runner_host",
            storage: "runner_host",
            managed: false,
            hasPickleWeights: false,
            tags: ["ollama", "local"],
          });
          resolvedPaths.set(slug, { hostPath: confinedBlob, kind: "file" });
        } catch {
          // ignore non-JSON or malformed manifests
        }
      }
    }
  };
  await walkManifest(manifestsReal, 0, []);
}

export async function scanLocalModels(opts: LocalScanOptions): Promise<LocalScanResult> {
  const maxDepth = Math.min(opts.maxDepth ?? MAX_SCAN_DEPTH, MAX_SCAN_DEPTH);
  const maxEntries = Math.min(opts.maxEntries ?? MAX_SCAN_ENTRIES, MAX_SCAN_ENTRIES);
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? homedir();

  const rawRoots = [...opts.scanRoots];
  if (opts.includeDefaultHfHome) {
    const hfHome = env.HF_HOME?.trim()
      ? join(env.HF_HOME.trim(), "hub")
      : env.XDG_CACHE_HOME?.trim()
        ? join(env.XDG_CACHE_HOME.trim(), "huggingface", "hub")
        : join(home, ".cache", "huggingface", "hub");
    rawRoots.push(hfHome);
  }
  if (opts.includeDefaultOllama) {
    rawRoots.push(join(home, ".ollama", "models"));
  }

  const uniqueRoots: string[] = [];
  const seenRoots = new Set<string>();
  for (const r of rawRoots) {
    const trimmed = r.trim();
    if (!trimmed) continue;
    try {
      const real = await realpath(resolve(trimmed));
      if (!seenRoots.has(real)) {
        seenRoots.add(real);
        uniqueRoots.push(real);
      }
    } catch {
      // skip nonexistent scan root
    }
  }

  const artifacts: RuntimeArtifactInfo[] = [];
  const resolvedPaths = new Map<string, ResolvedLocalArtifact>();
  const usedSlugs = new Set<string>();
  const budget = { entries: 0, maxEntries, truncated: false };

  const walk = async (dirPath: string, rootReal: string, depth: number): Promise<void> => {
    if (
      depth > maxDepth ||
      budget.entries >= budget.maxEntries ||
      artifacts.length >= MAX_SCANNED_ARTIFACTS
    ) {
      if (budget.entries >= budget.maxEntries) budget.truncated = true;
      return;
    }

    const dirName = basename(dirPath);

    // Recognize HF cache repos: models--org--repo/snapshots/<commitSha>
    if (dirName.startsWith("models--")) {
      const snapshotsDir = join(dirPath, "snapshots");
      const snapshotsReal = await resolveConfined(snapshotsDir, rootReal);
      if (snapshotsReal) {
        const revs = await readdir(snapshotsReal).catch(() => []);
        const repoAlias = dirName.slice("models--".length).replaceAll("--", "-");
        for (const rev of revs) {
          if (budget.entries >= budget.maxEntries || artifacts.length >= MAX_SCANNED_ARTIFACTS) {
            budget.truncated = true;
            return;
          }
          budget.entries += 1;
          const snapPath = join(snapshotsReal, rev);
          const snapReal = await resolveConfined(snapPath, rootReal);
          if (!snapReal) continue;
          const inspected = await inspectDirWeights(snapReal, rootReal);
          if (inspected.files.length === 0) continue;
          const { format, hasPickleWeights } = detectModelFormat(inspected.files);
          const slug = makeLocalSlug(repoAlias, usedSlugs);
          artifacts.push({
            name: slug,
            kind: "dir",
            sizeBytes: inspected.totalBytes,
            available: true,
            provider: "machinelearning-models",
            source: "local",
            ...(COMMIT_SHA_RE.test(rev) ? { revision: rev } : {}),
            format,
            storageTarget: "runner_host",
            storage: "runner_host",
            managed: false,
            hasPickleWeights,
            tags: ["hf-cache", "local", ...(hasPickleWeights ? ["pickle-warning"] : [])],
          });
          resolvedPaths.set(slug, { hostPath: snapReal, kind: "dir" });
        }
        return;
      }
    }

    // Check if this directory itself is a model directory (safetensors / pickle weights)
    if (depth > 0) {
      const inspected = await inspectDirWeights(dirPath, rootReal);
      const hasSafetensors = inspected.files.some((f) => f.toLowerCase().endsWith(".safetensors"));
      const hasPickle = inspected.files.some((f) => /\.(?:bin|pt|pth|pkl|ckpt)$/i.test(f));
      if (hasSafetensors || (inspected.hasConfig && hasPickle)) {
        const { format, hasPickleWeights } = detectModelFormat(inspected.files);
        const slug = makeLocalSlug(dirName, usedSlugs);
        artifacts.push({
          name: slug,
          kind: "dir",
          sizeBytes: inspected.totalBytes,
          available: true,
          provider: "machinelearning-models",
          source: "local",
          format,
          storageTarget: "runner_host",
          storage: "runner_host",
          managed: false,
          hasPickleWeights,
          tags: ["local", ...(hasPickleWeights ? ["pickle-warning"] : [])],
        });
        resolvedPaths.set(slug, { hostPath: dirPath, kind: "dir" });
        return;
      }
    }

    let entries: string[];
    try {
      entries = await readdir(dirPath);
    } catch {
      return;
    }

    for (const name of entries) {
      if (budget.entries >= budget.maxEntries || artifacts.length >= MAX_SCANNED_ARTIFACTS) {
        budget.truncated = true;
        return;
      }
      budget.entries += 1;
      const full = join(dirPath, name);
      const st = await lstat(full).catch(() => null);
      if (!st) continue;

      // Enforce strict symlink confinement via realpath against rootReal.
      const confined = await resolveConfined(full, rootReal);
      if (!confined) continue;

      const realSt = st.isSymbolicLink() ? await lstat(confined).catch(() => null) : st;
      if (!realSt) continue;

      if (realSt.isDirectory()) {
        await walk(confined, rootReal, depth + 1);
      } else if (realSt.isFile() && STANDALONE_FILE_RE.test(name)) {
        const { format, hasPickleWeights } = detectModelFormat([name]);
        const stem = name.replace(/\.[^.]+$/, "");
        const slug = makeLocalSlug(stem, usedSlugs);
        artifacts.push({
          name: slug,
          kind: "file",
          sizeBytes: realSt.size,
          available: true,
          provider: "machinelearning-models",
          source: "local",
          format,
          storageTarget: "runner_host",
          storage: "runner_host",
          managed: false,
          hasPickleWeights,
          tags: ["local", format],
        });
        resolvedPaths.set(slug, { hostPath: confined, kind: "file" });
      } else if (realSt.isFile() && /\.(?:bin|pt|pth|pkl|ckpt)$/i.test(name) && depth === 0) {
        const stem = name.replace(/\.[^.]+$/, "");
        const slug = makeLocalSlug(stem, usedSlugs);
        artifacts.push({
          name: slug,
          kind: "file",
          sizeBytes: realSt.size,
          available: true,
          provider: "machinelearning-models",
          source: "local",
          format: "pickle_legacy",
          storageTarget: "runner_host",
          storage: "runner_host",
          managed: false,
          hasPickleWeights: true,
          tags: ["local", "pickle-warning"],
        });
        resolvedPaths.set(slug, { hostPath: confined, kind: "file" });
      }
    }
  };

  for (const rootReal of uniqueRoots) {
    if (budget.entries >= budget.maxEntries || artifacts.length >= MAX_SCANNED_ARTIFACTS) break;
    // Detect Ollama models root (contains both manifests/ and blobs/)
    const hasOllamaManifests = await resolveConfined(join(rootReal, "manifests"), rootReal);
    const hasOllamaBlobs = await resolveConfined(join(rootReal, "blobs"), rootReal);
    if (hasOllamaManifests && hasOllamaBlobs) {
      await scanOllamaManifests(rootReal, rootReal, usedSlugs, artifacts, resolvedPaths, budget);
    } else {
      await walk(rootReal, rootReal, 0);
    }
  }

  return {
    artifacts,
    resolvedPaths,
    scannedEntries: budget.entries,
    truncated: budget.truncated,
  };
}
