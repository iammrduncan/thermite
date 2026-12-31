import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ThermiteError } from "@thermite/core/errors";
import { parseGitRemoteUrl } from "@thermite/core/git";
import {
  BASE_GIT_ENV,
  buildSafeGitArgs,
  type GitAuthContext,
  runGitWithAuth,
  scrubGitOutput,
} from "../../git/exec.ts";
import type { ResolveProviderHost } from "../../providers/ssrf.ts";

type R<T> = Readonly<T>;
const execFileP = promisify(execFile);
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control bytes in git refs
const BAD_REF_RE = /[\x00-\x1f\x7f\s+~^:?*[\\]|@{|\.\.|\/\//;
const valE = (m: string) => new ThermiteError("VALIDATION_ERROR", m);
const forbE = (m: string) => new ThermiteError("FORBIDDEN", m);
const isEnoent = (e: unknown) => e instanceof Error && "code" in e && e.code === "ENOENT";

type B1 = { bareRepoPath: string; targetCommit: string; refName: string; sinceCommit?: string };
type R1 = { bundlePath: string; commit: string; incremental: boolean; bytes: number };
type A1 = { targetRepoDir: string; bundlePath: string; branchName: string };
export type GitExecOptions = R<{
  cwd?: string;
  env?: R<Record<string, string>>;
  redact?: readonly string[];
  auth?: GitAuthContext | null;
  remoteUrl?: string;
  allowLoopback?: boolean;
  resolveHost?: ResolveProviderHost;
}>;
export type CreateIncrementalBundleOptions = R<B1 & { outputPath: string }>;
export type IncrementalBundleResult = R<R1>;
export type ApplyIncrementalPullOptions = R<A1>;
export type ApplyIncrementalPullResult = R<{ commit: string; branch: string }>;

export function scrubStrings(text: string, secrets?: readonly string[]): string {
  return scrubGitOutput(text, secrets);
}

export function assertSafeRefName(raw: string, label = "ref"): string {
  const segBad = (s: string) =>
    !s || s === "." || s === ".." || s.startsWith(".") || s.endsWith(".lock");
  if (
    !raw ||
    raw === "@" ||
    /^[-/]|[/.\s]$/.test(raw) ||
    BAD_REF_RE.test(raw) ||
    raw.split("/").some(segBad)
  ) {
    throw valE(`Invalid git ${label}: ${raw}`);
  }
  return raw;
}

export const normalizeBranchRef = (raw: string, label = "branch"): string =>
  assertSafeRefName(raw.replace(/^refs\/heads\//, ""), label);

export function assertSafePath(raw: string, label: string): string {
  if (!raw || /^-|[\0\r\n]/.test(raw)) throw valE(`Invalid ${label}`);
  return path.resolve(raw);
}

const isInside = (root: string, target: string) => {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

export async function confineOutputPath(rootDir: string, outputPath: string): Promise<string> {
  if (!outputPath || /^-|[\0\r\n]/.test(outputPath)) throw valE("Invalid outputPath");
  const rawRoot = assertSafePath(rootDir, "bundlesDir");
  await fs.mkdir(rawRoot, { recursive: true });
  const realRoot = await fs.realpath(rawRoot);
  let cand = path.resolve(realRoot, outputPath);
  if (!isInside(realRoot, cand) && isInside(rawRoot, cand)) {
    cand = path.resolve(realRoot, path.relative(rawRoot, cand));
  }
  if (!isInside(realRoot, cand)) throw forbE("Bundle outputPath escapes bundlesDir");
  const parts = path.relative(realRoot, cand).split(path.sep).filter(Boolean);
  let cur = realRoot;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i] ?? "");
    const st = await fs.lstat(cur).catch((e) => (isEnoent(e) ? null : Promise.reject(e)));
    if (!st) return path.join(cur, ...parts.slice(i + 1));
    if (st.isSymbolicLink()) {
      const target = await fs.realpath(cur).catch(() => null);
      if (!target || !isInside(realRoot, target))
        throw forbE("Bundle outputPath symlink escapes bundlesDir");
      cur = target;
    } else if (i === parts.length - 1 && st.isDirectory()) {
      throw valE("Bundle outputPath must be a file");
    }
  }
  if (!isInside(realRoot, cur)) throw forbE("Bundle outputPath escapes bundlesDir");
  return cur;
}

export async function execGit(args: readonly string[], opts?: GitExecOptions): Promise<string> {
  if (opts?.auth) {
    const res = await runGitWithAuth(args, {
      cwd: opts.cwd,
      remoteUrl: opts.remoteUrl,
      auth: opts.auth,
      env: opts.env,
      redact: opts.redact,
      allowLoopback: opts.allowLoopback,
      resolveHost: opts.resolveHost,
    });
    return res.stdout;
  }
  const parsedRemote = opts?.remoteUrl ? parseGitRemoteUrl(opts.remoteUrl) : null;
  const isRemoteTransport =
    (parsedRemote !== null && parsedRemote.transport !== "local") ||
    args.some((a) => {
      const p = parseGitRemoteUrl(a);
      return p !== null && p.transport !== "local";
    });
  const safeArgs = buildSafeGitArgs({ allowFileProtocol: !isRemoteTransport });
  const env = { ...process.env, ...opts?.env, ...BASE_GIT_ENV };
  const o = { cwd: opts?.cwd, env, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 };
  try {
    return (await execFileP("git", [...safeArgs, ...args], o)).stdout;
  } catch (err) {
    const se = err instanceof Error && "stderr" in err ? String(err.stderr) : "";
    const raw = se.trim() || (err instanceof Error ? err.message : String(err));
    throw new ThermiteError(
      "INTERNAL",
      `git ${args[0] ?? ""} failed: ${scrubStrings(raw, opts?.redact)}`,
    );
  }
}

export const gitDir = (dir: string, args: readonly string[], opts?: GitExecOptions) =>
  execGit(["--git-dir", dir, ...args], opts);

export const revCommit = (dir: string, ref: string, label = "commitRef") =>
  gitDir(dir, ["rev-parse", "--verify", `${assertSafeRefName(ref, label)}^{commit}`]).then((s) =>
    s.trim(),
  );

export async function createIncrementalBundle(
  opts: CreateIncrementalBundleOptions,
): Promise<IncrementalBundleResult> {
  const repoPath = assertSafePath(opts.bareRepoPath, "bareRepoPath");
  const bundlePath = assertSafePath(opts.outputPath, "outputPath");
  const fullRef = `refs/heads/${normalizeBranchRef(opts.refName, "refName")}`;
  const commit = await revCommit(repoPath, opts.targetCommit, "targetCommit");

  let incremental = false;
  let revSpec = fullRef;
  if (opts.sinceCommit) {
    const sinceSha = await revCommit(repoPath, opts.sinceCommit, "sinceCommit").catch(() => null);
    if (sinceSha && sinceSha !== commit) {
      const ok = await gitDir(repoPath, ["merge-base", "--is-ancestor", sinceSha, commit]).then(
        () => true,
        () => false,
      );
      if (ok) {
        incremental = true;
        revSpec = `${sinceSha}..${fullRef}`;
      }
    }
  }
  const curRef = await gitDir(repoPath, ["rev-parse", "--verify", fullRef]).then(
    (s) => s.trim(),
    () => null,
  );
  let bundleRepo = repoPath;
  let tmpDir: string | null = null;
  try {
    if (curRef !== commit) {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-bundle-"));
      await execGit(["init", "--bare", "--quiet", tmpDir]);
      await fs.writeFile(
        path.join(tmpDir, "objects", "info", "alternates"),
        `${path.join(repoPath, "objects")}\n`,
      );
      await gitDir(tmpDir, ["update-ref", fullRef, commit]);
      bundleRepo = tmpDir;
    }
    await fs.mkdir(path.dirname(bundlePath), { recursive: true });
    await gitDir(bundleRepo, ["bundle", "create", bundlePath, revSpec]);
    await gitDir(bundleRepo, ["bundle", "verify", bundlePath]);
    return { bundlePath, commit, incremental, bytes: (await fs.stat(bundlePath)).size };
  } finally {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

export async function applyIncrementalPull(
  opts: ApplyIncrementalPullOptions,
): Promise<ApplyIncrementalPullResult> {
  const repoDir = assertSafePath(opts.targetRepoDir, "targetRepoDir");
  const bundlePath = assertSafePath(opts.bundlePath, "bundlePath");
  const branch = normalizeBranchRef(opts.branchName, "branchName");
  const ref = `refs/heads/${branch}`;
  await execGit(["fetch", "--no-tags", bundlePath, `${ref}:${ref}`], { cwd: repoDir });
  const commit = (await execGit(["rev-parse", "--verify", ref], { cwd: repoDir })).trim();
  return { commit, branch };
}
