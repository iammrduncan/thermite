import fs from "node:fs/promises";
import path from "node:path";
import { ThermiteError } from "@thermite/core/errors";
import { parseGitRemoteUrl } from "@thermite/core/git";

export const BLOCKED_LOCAL_GIT_SYSTEM_ROOTS = [
  "/var/lib/thermite",
  "/etc/thermite",
  "/proc",
  "/sys",
  "/dev",
] as const;

export type AssertSafeLocalGitPathOptions = Readonly<{
  dataDir: string;
  allowLocal?: boolean;
}>;

const MAX_SYMLINK_HOPS = 40;
const forb = (m: string) => new ThermiteError("FORBIDDEN", m);
const valE = (m: string) => new ThermiteError("VALIDATION_ERROR", m);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isSameOrInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * POSIX-exact canonicalizer that resolves existing and dangling symlinks segment-by-segment
 * against the real parent directory before collapsing `..` segments, preventing bypasses via
 * relative dangling symlinks or `..` traversals through symlinked parent directories.
 */
async function canonicalizePosixPath(rawFsPath: string): Promise<string> {
  const base = path.isAbsolute(rawFsPath) ? "" : await fs.realpath(process.cwd());
  const queue = [...(base ? base.split("/") : []), ...rawFsPath.split("/")].filter(Boolean);
  let cur = "/";
  let hops = 0;
  while (queue.length > 0) {
    const seg = queue.shift() ?? "";
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      cur = path.dirname(cur);
      continue;
    }
    const next = path.join(cur, seg);
    const lst = await fs.lstat(next).catch((err: unknown) => {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") return null;
      throw forb(`Local Git path cannot be resolved safely (${code ?? "error"}).`);
    });
    if (lst?.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) throw forb("Local Git path exceeds symlink resolution limit.");
      const target = await fs.readlink(next);
      const targetSegs = target.split("/").filter(Boolean);
      if (path.isAbsolute(target)) cur = "/";
      queue.unshift(...targetSegs);
      continue;
    }
    cur = next;
  }
  return cur;
}

async function collectBlockedRoots(dataDir: string): Promise<string[]> {
  const roots = new Set<string>();
  for (const raw of [...(dataDir.trim() ? [dataDir] : []), ...BLOCKED_LOCAL_GIT_SYSTEM_ROOTS]) {
    const abs = path.resolve(raw.trim());
    roots.add(abs);
    const canon =
      (await fs.realpath(abs).catch(() => null)) ??
      (await canonicalizePosixPath(abs).catch(() => null));
    if (canon) roots.add(canon);
  }
  return [...roots];
}

export async function assertSafeLocalGitPath(
  rawPath: string,
  opts: AssertSafeLocalGitPathOptions,
): Promise<string> {
  if (typeof rawPath !== "string") throw valE("Local Git path must be a string.");
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.startsWith("-") || hasControlChars(trimmed)) {
    throw valE("Invalid local Git repository path.");
  }

  let fsPath: string;
  if (/^file:\/\//i.test(trimmed)) {
    const parsed = parseGitRemoteUrl(trimmed);
    if (parsed?.transport !== "local") {
      throw valE("Invalid file:// Git repository URL (only empty or localhost authority allowed).");
    }
    fsPath = parsed.repoPath;
  } else if (trimmed.includes("://")) {
    throw valE("Expected a local filesystem path or file:// URL.");
  } else {
    fsPath = trimmed;
  }

  if (opts.allowLocal === false) {
    throw forb("Local filesystem Git paths are not permitted by policy.");
  }

  const canonical = await canonicalizePosixPath(fsPath);
  for (const blocked of await collectBlockedRoots(opts.dataDir)) {
    if (isSameOrInside(blocked, canonical)) {
      throw forb(`Local Git path resolves inside restricted directory ("${blocked}").`);
    }
  }
  return canonical;
}
