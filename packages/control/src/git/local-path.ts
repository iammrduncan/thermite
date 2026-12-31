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

async function canonicalizeWithAncestorWalk(rawFsPath: string, hops = 0): Promise<string> {
  if (hops > MAX_SYMLINK_HOPS) throw forb("Local Git path exceeds symlink resolution limit.");
  const abs = path.resolve(rawFsPath);
  const tail: string[] = [];
  for (let cur = abs; ; ) {
    try {
      const real = await fs.realpath(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        throw forb(`Local Git path cannot be resolved safely (${code ?? "error"}).`);
      }
      // Catch dangling symlinks pointing at restricted paths rather than walking past them.
      const lst = await fs.lstat(cur).catch((lerr: unknown) => {
        const lcode = (lerr as NodeJS.ErrnoException | null)?.code;
        if (lcode === "ENOENT") return null;
        throw forb(`Local Git path cannot be inspected safely (${lcode ?? "error"}).`);
      });
      if (lst?.isSymbolicLink()) {
        const target = path.resolve(path.dirname(cur), await fs.readlink(cur));
        const nextPath = tail.length > 0 ? path.join(target, ...tail.reverse()) : target;
        return canonicalizeWithAncestorWalk(nextPath, hops + 1);
      }
      const parent = path.dirname(cur);
      if (parent === cur) return tail.length > 0 ? path.join(cur, ...tail.reverse()) : cur;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

async function collectBlockedRoots(dataDir: string): Promise<string[]> {
  const roots = new Set<string>();
  for (const raw of [...(dataDir.trim() ? [dataDir] : []), ...BLOCKED_LOCAL_GIT_SYSTEM_ROOTS]) {
    const abs = path.resolve(raw.trim());
    roots.add(abs);
    const canon =
      (await fs.realpath(abs).catch(() => null)) ??
      (await canonicalizeWithAncestorWalk(abs).catch(() => null));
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

  const canonical = await canonicalizeWithAncestorWalk(fsPath);
  for (const blocked of await collectBlockedRoots(opts.dataDir)) {
    if (isSameOrInside(blocked, canonical)) {
      throw forb(`Local Git path resolves inside restricted directory ("${blocked}").`);
    }
  }
  return canonical;
}
