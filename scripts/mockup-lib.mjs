import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export const MOCKUPS_DIR_REL = "docs/plan/v1/mockups";
export const CACHE_ROOT_REL = ".internal/mockup-cache";
export const WORK_ROOT_REL = ".internal/mockup-work";

// Keep the preview shell current. mock-control.ts and scenarios.ts depend on the
// Core API at baseCommit and must travel with that snapshot (or the live baseline).
const HARNESS_OVERLAY_FILES = [
  "packages/ui/mockup.html",
  "packages/ui/vite.mockup.config.ts",
  "packages/ui/src/mockup/MockupShell.tsx",
  "packages/ui/src/mockup/main.tsx",
  "packages/ui/src/mockup/mockup.css",
  "packages/ui/src/mockup/phase-types.ts",
  "packages/ui/src/mockup/active-phase.json",
  "packages/ui/src/mockup/active-phase-mock.tsx",
];

function git(repoRoot, args, opts = {}) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
}

export function resolveCommitSha(repoRoot, rev = "HEAD") {
  return git(repoRoot, ["rev-parse", "--verify", `${rev}^{commit}`]).trim();
}

export function commitExists(repoRoot, rev) {
  if (!rev || typeof rev !== "string") return false;
  const res = spawnSync("git", ["cat-file", "-e", `${rev}^{commit}`], {
    cwd: repoRoot,
    stdio: "ignore",
  });
  return res.status === 0;
}

function readPhaseDir(dirPath, status) {
  const manifestPath = join(dirPath, "mockup.json");
  if (!existsSync(manifestPath)) return null;
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!manifest || typeof manifest.id !== "string" || !manifest.id.trim()) {
    throw new Error(`Missing "id" in ${manifestPath}`);
  }
  const patchPath = join(dirPath, "ui.patch");
  const mockTsxPath = join(dirPath, "mock.tsx");
  const mockTsPath = join(dirPath, "mock.ts");
  return {
    id: manifest.id,
    dir: dirPath,
    manifestPath,
    patchPath: existsSync(patchPath) ? patchPath : null,
    mockPath: existsSync(mockTsxPath) ? mockTsxPath : existsSync(mockTsPath) ? mockTsPath : null,
    status,
    manifest: {
      ...manifest,
      status,
    },
  };
}

function scanPhaseFolder(folderPath, status) {
  if (!existsSync(folderPath)) return [];
  const entries = [];
  for (const dirent of readdirSync(folderPath, { withFileTypes: true })) {
    if (!dirent.isDirectory() || dirent.name.startsWith("_") || dirent.name.startsWith(".")) {
      continue;
    }
    const found = readPhaseDir(join(folderPath, dirent.name), status);
    if (found) entries.push(found);
  }
  entries.sort((a, b) => a.manifest.title.localeCompare(b.manifest.title));
  return entries;
}

export function discoverMockupPhases(repoRoot) {
  const mockupsRoot = resolve(repoRoot, MOCKUPS_DIR_REL);
  const active = scanPhaseFolder(mockupsRoot, "active");
  const archived = scanPhaseFolder(join(mockupsRoot, "_completed"), "completed");
  return {
    active,
    archived,
    all: [...active, ...archived],
    defaultPhaseId: active[0]?.id ?? "baseline",
  };
}

export function toCatalogResponse(discovered) {
  const toEntry = (p) => ({
    id: p.id,
    title: p.manifest.title,
    summary: p.manifest.summary ?? "",
    phaseDoc: p.manifest.phaseDoc ?? "",
    baseCommit: p.manifest.baseCommit ?? "",
    status: p.status,
    ...(p.manifest.archivedAt ? { archivedAt: p.manifest.archivedAt } : {}),
    hasPatch: Boolean(p.patchPath),
  });
  return {
    active: discovered.active.map(toEntry),
    archived: discovered.archived.map(toEntry),
    defaultPhaseId: discovered.defaultPhaseId,
  };
}

function walkFilesForHash(dir, hash, relPrefix = "") {
  if (!existsSync(dir)) return;
  const items = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const item of items) {
    if (
      item.name === "node_modules" ||
      item.name === "dist" ||
      item.name === "dist-mockup" ||
      item.name.startsWith(".")
    ) {
      continue;
    }
    const full = join(dir, item.name);
    const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
    if (item.isDirectory()) {
      walkFilesForHash(full, hash, rel);
    } else if (item.isFile()) {
      const st = statSync(full);
      hash.update(`${rel}:${st.size}:${st.mtimeMs}\n`);
    }
  }
}

export function computePhaseBuildHash(repoRoot, phase, { base, singleFile }) {
  const hash = createHash("sha256");
  hash.update(`v3|base=${base}|singleFile=${singleFile ? "1" : "0"}\n`);

  // Always hash current mockup harness overlay files so harness edits invalidate cache cleanly.
  for (const rel of HARNESS_OVERLAY_FILES) {
    const abs = resolve(repoRoot, rel);
    if (existsSync(abs)) {
      hash.update(`harness:${rel}:`);
      hash.update(readFileSync(abs));
      hash.update("\n");
    }
  }

  if (!phase) {
    hash.update("phase:baseline\n");
    for (const pkg of ["packages/core/src", "packages/design-system/src", "packages/ui/src"]) {
      walkFilesForHash(resolve(repoRoot, pkg), hash, pkg);
    }
    return hash.digest("hex");
  }

  const baseSha = resolveCommitSha(repoRoot, phase.manifest.baseCommit || "HEAD");
  hash.update(`phase:${phase.id}|status:${phase.status}|base:${baseSha}\n`);
  hash.update(readFileSync(phase.manifestPath));
  if (phase.patchPath && existsSync(phase.patchPath)) {
    hash.update("\npatch:\n");
    hash.update(readFileSync(phase.patchPath));
  }
  if (phase.mockPath && existsSync(phase.mockPath)) {
    hash.update("\nmock:\n");
    hash.update(readFileSync(phase.mockPath));
  }
  return hash.digest("hex");
}

function linkWorkspaceNodeModules(repoRoot, destDir) {
  const srcModules = resolve(repoRoot, "node_modules");
  const dstModules = join(destDir, "node_modules");
  mkdirSync(dstModules, { recursive: true });

  for (const entry of readdirSync(srcModules)) {
    if (entry === "@iammrduncan" || entry === "@thermite") continue;
    symlinkSync(join(srcModules, entry), join(dstModules, entry));
  }

  const mgScope = join(dstModules, "@iammrduncan");
  mkdirSync(mgScope, { recursive: true });
  symlinkSync(join(destDir, "packages/design-system"), join(mgScope, "magnesium"));

  const thScope = join(dstModules, "@thermite");
  mkdirSync(thScope, { recursive: true });
  symlinkSync(join(destDir, "packages/core"), join(thScope, "core"));
  symlinkSync(join(destDir, "packages/ui"), join(thScope, "ui"));
}

function extractArchiveFromCommit(repoRoot, commitSha, destDir) {
  mkdirSync(destDir, { recursive: true });
  const archiveBuf = execFileSync(
    "git",
    [
      "archive",
      "--format=tar",
      commitSha,
      "package.json",
      "tsconfig.json",
      "tsconfig.base.json",
      "packages/core",
      "packages/design-system",
      "packages/ui",
    ],
    { cwd: repoRoot, maxBuffer: 128 * 1024 * 1024 },
  );
  const tarRes = spawnSync("tar", ["-x", "-C", destDir], {
    input: archiveBuf,
    encoding: "utf8",
  });
  if (tarRes.status !== 0) {
    throw new Error(`tar extract failed for ${commitSha}: ${tarRes.stderr || tarRes.stdout}`);
  }
}

function copyWorkingTreePackages(repoRoot, destDir) {
  mkdirSync(destDir, { recursive: true });
  for (const f of ["package.json", "tsconfig.json", "tsconfig.base.json"]) {
    if (existsSync(resolve(repoRoot, f))) cpSync(resolve(repoRoot, f), join(destDir, f));
  }
  for (const pkg of ["packages/core", "packages/design-system", "packages/ui"]) {
    cpSync(resolve(repoRoot, pkg), join(destDir, pkg), {
      recursive: true,
      filter: (src) => {
        const base = src.split("/").pop() ?? "";
        return base !== "node_modules" && base !== "dist" && base !== "dist-mockup";
      },
    });
  }
}

export function materializePhaseWorkspace(repoRoot, phase, destDir) {
  rmSync(destDir, { recursive: true, force: true });

  if (!phase) {
    copyWorkingTreePackages(repoRoot, destDir);
  } else {
    const baseSha = resolveCommitSha(repoRoot, phase.manifest.baseCommit || "HEAD");
    extractArchiveFromCommit(repoRoot, baseSha, destDir);
  }

  // Overlay current mockup harness files so historical baseCommits get the latest bar/notes/iframe bridge.
  for (const rel of HARNESS_OVERLAY_FILES) {
    const src = resolve(repoRoot, rel);
    if (!existsSync(src)) continue;
    const dst = join(destDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst);
  }

  // Ensure file:// safe base URL guard in api.ts for older commits when exporting single-file.
  const apiPath = join(destDir, "packages/ui/src/app/api.ts");
  if (existsSync(apiPath)) {
    const apiSrc = readFileSync(apiPath, "utf8");
    const oldSnippet =
      'typeof window !== "undefined" && window.location?.origin ? window.location.origin : ""';
    const safeSnippet =
      'typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null" ? window.location.origin : ""';
    if (apiSrc.includes(oldSnippet)) {
      writeFileSync(apiPath, apiSrc.replace(oldSnippet, safeSnippet));
    }
  }

  // Apply real inline UI patch against baseCommit strictly inside destDir (isolated from outer .git).
  if (phase?.patchPath && existsSync(phase.patchPath)) {
    const patchContent = readFileSync(phase.patchPath, "utf8");
    if (patchContent.trim()) {
      const isolatedEnv = {
        ...process.env,
        GIT_CEILING_DIRECTORIES: dirname(destDir),
      };
      const checkRes = spawnSync("git", ["apply", "--check", phase.patchPath], {
        cwd: destDir,
        env: isolatedEnv,
        encoding: "utf8",
      });
      if (checkRes.status !== 0) {
        throw new Error(
          `ui.patch failed to apply cleanly to baseCommit ${phase.manifest.baseCommit}:\n${checkRes.stderr || checkRes.stdout}`,
        );
      }
      const applyRes = spawnSync("git", ["apply", phase.patchPath], {
        cwd: destDir,
        env: isolatedEnv,
        encoding: "utf8",
      });
      if (applyRes.status !== 0) {
        throw new Error(`git apply failed for ${phase.id}:\n${applyRes.stderr || applyRes.stdout}`);
      }
    }
  }

  // Inject active phase manifest JSON + optional mock.ts hooks.
  const activeJsonPath = join(destDir, "packages/ui/src/mockup/active-phase.json");
  writeFileSync(
    activeJsonPath,
    `${JSON.stringify(phase ? phase.manifest : null, null, 2)}\n`,
    "utf8",
  );
  if (phase?.mockPath && existsSync(phase.mockPath)) {
    cpSync(phase.mockPath, join(destDir, "packages/ui/src/mockup/active-phase-mock.tsx"));
  }

  linkWorkspaceNodeModules(repoRoot, destDir);
}

const inflightBuilds = new Map();

export async function buildPhaseBundle(
  repoRoot,
  phase,
  { base = "./", singleFile = false, force = false } = {},
) {
  const slug = phase ? phase.id : "baseline";
  const cacheKey = `${slug}:${singleFile ? "single" : "dir"}:${base}`;
  const existing = inflightBuilds.get(cacheKey);
  if (existing) return existing;

  const task = (async () => {
    const start = Date.now();
    const cacheDir = resolve(repoRoot, CACHE_ROOT_REL, singleFile ? `${slug}-single` : slug);
    const distDir = join(cacheDir, "dist");
    const hashFile = join(cacheDir, "build.sha256");
    const nextHash = computePhaseBuildHash(repoRoot, phase, { base, singleFile });

    if (
      !force &&
      existsSync(join(distDir, "mockup.html")) &&
      existsSync(hashFile) &&
      readFileSync(hashFile, "utf8").trim() === nextHash
    ) {
      return { distDir, hash: nextHash, rebuilt: false, durationMs: Date.now() - start };
    }

    const stagingDir = join(cacheDir, `staging-${Date.now()}`);
    mkdirSync(cacheDir, { recursive: true });
    try {
      materializePhaseWorkspace(repoRoot, phase, stagingDir);
      const viteBin = resolve(repoRoot, "node_modules/.bin/vite");
      const res = spawnSync(viteBin, ["build", "--config", "vite.mockup.config.ts"], {
        cwd: join(stagingDir, "packages/ui"),
        encoding: "utf8",
        env: {
          ...process.env,
          THERMITE_MOCKUP_BASE: base,
          ...(singleFile
            ? { THERMITE_MOCKUP_SINGLEFILE: "1" }
            : { THERMITE_MOCKUP_SINGLEFILE: "0" }),
        },
      });
      if (res.status !== 0) {
        throw new Error(
          `Vite mockup build failed for "${slug}":\n${res.stderr || res.stdout || "unknown error"}`,
        );
      }

      const builtDist = join(stagingDir, "packages/ui/dist-mockup");
      const nextDist = join(cacheDir, `dist-next-${Date.now()}`);
      cpSync(builtDist, nextDist, { recursive: true });
      rmSync(distDir, { recursive: true, force: true });
      renameSync(nextDist, distDir);
      writeFileSync(hashFile, `${nextHash}\n`, "utf8");
      return { distDir, hash: nextHash, rebuilt: true, durationMs: Date.now() - start };
    } finally {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  })();

  inflightBuilds.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inflightBuilds.delete(cacheKey);
  }
}

export function validatePhasePatch(repoRoot, phase) {
  const errors = [];
  if (!phase.manifest.baseCommit) {
    errors.push(`${phase.id}: missing "baseCommit" in mockup.json`);
    return errors;
  }
  if (!commitExists(repoRoot, phase.manifest.baseCommit)) {
    errors.push(`${phase.id}: baseCommit "${phase.manifest.baseCommit}" not found in git history`);
    return errors;
  }
  if (!Array.isArray(phase.manifest.tabs) || phase.manifest.tabs.length === 0) {
    errors.push(`${phase.id}: mockup.json must declare at least 1 tab`);
  }
  if (!Array.isArray(phase.manifest.notes) || phase.manifest.notes.length === 0) {
    errors.push(`${phase.id}: mockup.json must declare phase-scoped notes`);
  }
  if (phase.patchPath && existsSync(phase.patchPath)) {
    const tmpDir = resolve(repoRoot, CACHE_ROOT_REL, `_verify-${phase.id}-${Date.now()}`);
    try {
      const baseSha = resolveCommitSha(repoRoot, phase.manifest.baseCommit);
      extractArchiveFromCommit(repoRoot, baseSha, tmpDir);
      const patchContent = readFileSync(phase.patchPath, "utf8");
      if (patchContent.trim()) {
        const res = spawnSync("git", ["apply", "--check", phase.patchPath], {
          cwd: tmpDir,
          env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(tmpDir) },
          encoding: "utf8",
        });
        if (res.status !== 0) {
          errors.push(
            `${phase.id}: ui.patch does not apply cleanly to ${phase.manifest.baseCommit}: ${(res.stderr || res.stdout).trim()}`,
          );
        }
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  return errors;
}
