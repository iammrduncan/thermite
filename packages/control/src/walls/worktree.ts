import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isPathBlockedByRuntime } from "@thermite/core/campaign";
import { ThermiteError } from "@thermite/core/errors";
import { parseGitRemoteUrl, validateSafeRepoUrl } from "@thermite/core/git";
import type { CampaignRuntimeSpec, RunGitMode } from "@thermite/core/machine";
import { type GitAuthProvider, runGitWithAuth, scrubGitOutput } from "../git/exec.ts";
import { isInsideRoot } from "./jail.ts";

const execFileP = promisify(execFile);
const ID_RE = /^[a-zA-Z0-9._-]+$/;
type R<T> = Readonly<T>;
type C1 = { editablePaths: readonly string[]; message: string };
export type WorktreeManagerOptions = R<{
  mirrorsDir: string;
  worktreesDir: string;
  resolveAuth?: GitAuthProvider;
  allowLoopback?: boolean;
}>;
export type EnsureBareMirrorOptions = R<{
  gitCredentialId?: string | null;
  allowLoopback?: boolean;
}>;
export type InitManagedRunRepoOptions = R<{
  campaignYaml: string;
  readme?: string;
  branch?: string;
  author?: R<{ name: string; email: string }>;
}>;
export type EnsureRunMirrorOptions = R<
  EnsureBareMirrorOptions & {
    branch?: string;
    campaignId?: string;
  }
>;
export type EnsureRunRepoOptions = R<{
  mode: RunGitMode;
  runId: string;
  remoteUrl?: string | null;
  campaignYaml?: string;
  readme?: string;
  branch?: string;
  campaignId?: string;
  gitCredentialId?: string | null;
  allowLoopback?: boolean;
  author?: R<{ name: string; email: string }>;
}>;
export type CleanupRunAlternatesOptions = R<{
  mirrorKey?: string;
  removeRunRepo?: boolean;
}>;
export type RunBareRepoResult = R<{
  runId: string;
  repoId: string;
  bareRepoPath: string;
  mirrorDir: string;
  gitMode: RunGitMode;
  baseCommit: string;
  branch: string;
  cacheDir?: string;
  mirrorKey?: string;
  keepRef?: string;
}>;
export type TrialWorktreeRequest = R<{ repoId: string; trialId: string; ref?: string }>;
export type WorktreeDiffResult = R<{ changedFiles: string[]; patch: string; commitRef?: string }>;
export type WorktreeValidateOptions = R<{
  manifest?: R<{ runtime?: CampaignRuntimeSpec }> | null;
}>;
const toRuntimeBlockArg = (m?: R<{ runtime?: CampaignRuntimeSpec }> | null) =>
  m?.runtime?.dockerfile
    ? {
        runtime: {
          dockerfile: m.runtime.dockerfile,
          tmpfsMb: m.runtime.tmpfsMb,
          tmpfsExec: m.runtime.tmpfsExec,
          maxProcs: m.runtime.maxProcs,
          prepareTimeoutMs: m.runtime.prepareTimeoutMs,
        },
      }
    : undefined;
export type CommitTrialOptions = R<
  C1 & WorktreeValidateOptions & { author?: R<{ name: string; email: string }> }
>;
export type WorktreeManager = ReturnType<typeof createWorktreeManager>;
export type TrialWorktree = Awaited<ReturnType<WorktreeManager["createTrialWorktree"]>>;
const valE = (m: string, d?: unknown) => new ThermiteError("VALIDATION_ERROR", m, d);
const checkId = (v: string, l: string) => {
  if (!ID_RE.test(v) || v.includes("..") || v === ".") throw valE(`Invalid ${l}: ${v}`);
};
const refSegment = (v: string, label: string): string => {
  if (!v || v.includes("..") || v.includes("/") || v.includes("\\") || v.includes("\0")) {
    throw valE(`Invalid ${label} for git ref: ${v}`);
  }
  const clean = v.replace(/[^a-zA-Z0-9._-]+/g, "_");
  if (!clean || clean === "." || clean.startsWith("-") || clean.endsWith(".lock")) {
    throw valE(`Invalid ${label} for git ref: ${v}`);
  }
  return clean;
};
export function runAttemptRefName(runId: string, attemptId: string): string {
  return `refs/thermite/runs/${refSegment(runId, "runId")}/attempts/${refSegment(attemptId, "attemptId")}`;
}
export function runFrontierRefName(runId: string, laneId: string): string {
  return `refs/thermite/runs/${refSegment(runId, "runId")}/frontier/${refSegment(laneId, "laneId")}`;
}
export function runWipPreviewRefName(runId: string, laneId: string, seq: number | string): string {
  return `refs/thermite/runs/${refSegment(runId, "runId")}/wip/${refSegment(laneId, "laneId")}/${refSegment(String(seq), "seq")}`;
}
export function runRefsPrefix(runId: string): string {
  return `refs/thermite/runs/${refSegment(runId, "runId")}/`;
}
export function runAlternatesKeepRefName(runId: string): string {
  return `refs/thermite/alternates/${refSegment(runId, "runId")}`;
}
export function canonicalizeRemoteUrl(remoteUrl: string): string {
  const trimmed = remoteUrl.trim();
  const parsed = parseGitRemoteUrl(trimmed);
  if (!parsed) return trimmed;
  if (parsed.transport === "local") {
    return path.resolve(parsed.repoPath);
  }
  const cleanRepoPath = parsed.repoPath.replace(/^\/+|\/+$/g, "");
  if (parsed.transport === "https") {
    const origin = (parsed.origin ?? `https://${parsed.host}`).toLowerCase();
    return cleanRepoPath ? `${origin}/${cleanRepoPath}` : origin;
  }
  const portPart = parsed.port !== undefined ? `:${parsed.port}` : "";
  return `ssh://${parsed.host.toLowerCase()}${portPart}/${cleanRepoPath}`;
}
export function computeMirrorCacheKey(remoteUrl: string, gitCredentialId?: string | null): string {
  const canonical = canonicalizeRemoteUrl(remoteUrl);
  const credPart = gitCredentialId?.trim() || "public";
  return createHash("sha256").update(`${canonical}\0${credPart}`).digest("hex");
}
export function resolveRunBareRepoPath(mirrorsDir: string, runId: string): string {
  const seg = refSegment(runId, "runId");
  checkId(seg, "runId");
  const base = path.resolve(mirrorsDir);
  const runsDir = path.resolve(base, "runs");
  const repoDir = path.resolve(runsDir, `${seg}.git`);
  if (!isInsideRoot(runsDir, repoDir)) throw valE("Run bare repo escapes mirrorsDir");
  return repoDir;
}
function checkBranchName(raw: string): string {
  const clean = raw.trim().replace(/^refs\/heads\//, "");
  if (
    !clean ||
    clean === "@" ||
    clean.startsWith("-") ||
    clean.startsWith("/") ||
    clean.endsWith("/") ||
    clean.includes("..") ||
    clean.includes("//") ||
    clean.includes("\\") ||
    clean.includes("\0") ||
    /\s/.test(clean) ||
    clean.split("/").some((seg) => !seg || seg === "." || seg === ".." || seg.endsWith(".lock"))
  ) {
    throw valE(`Invalid git branch name: ${raw}`);
  }
  return clean;
}
const GC = ["core.fsmonitor=false", "core.hooksPath=/dev/null", "core.sshCommand=false"];
const GSAFE = [...GC, "protocol.ext.allow=never"].flatMap((c) => ["-c", c]);
const git = async (args: readonly string[], cwd?: string, env?: R<Record<string, string>>) => {
  const e = { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env };
  const o = { cwd, timeout: 60_000, maxBuffer: 32 * 1024 * 1024, env: e };
  const onE = (err: unknown) => {
    const se = err instanceof Error && "stderr" in err ? String(err.stderr) : "";
    const raw = se.trim() || (err instanceof Error ? err.message : String(err));
    throw new ThermiteError("INTERNAL", `git ${args[0] ?? ""} failed: ${scrubGitOutput(raw)}`);
  };
  return (await execFileP("git", [...GSAFE, ...args], o).catch(onE)).stdout;
};
const normP = (p: string) =>
  p
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");
const BAD_SEG = new Set(["", ".", "..", ".git", ".thermite"]);
export function matchesEditablePaths(relPath: string, editablePaths: readonly string[]): boolean {
  const n = relPath && !relPath.includes("\0") ? normP(relPath) : "";
  if (!n || n.startsWith("/") || n.split("/").some((s) => BAD_SEG.has(s.toLowerCase())))
    return false;
  return editablePaths.some((pat) => {
    const trimmed = pat.trim();
    const trailingSlash = /[\\/]+$/.test(trimmed);
    const p = normP(trimmed);
    if (!p) return false;
    const eff = trailingSlash && !p.endsWith("/**") && p !== "**" ? `${p}/**` : p;
    const a = eff.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\//g, "\0D");
    const b = a.replace(/\*\*/g, "\0A").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
    const rx = b.replaceAll("\0D", "(?:.*/)?").replaceAll("\0A", ".*");
    return new RegExp(/[*?]/.test(eff) ? `^${rx}$` : `^${rx}(?:/.*)?$`).test(n);
  });
}
export async function validateAndDiffWorktree(
  wtDir: string,
  editable: readonly string[],
  opts?: WorktreeValidateOptions,
) {
  const root = await fs.realpath(wtDir);
  const gp = path.join(root, ".git");
  const gst = await fs.lstat(gp).catch(() => null);
  if (!gst?.isFile()) throw valE("Tampered or missing worktree .git pointer");
  const gm = /^gitdir: ([^\r\n\0]+)$/.exec((await fs.readFile(gp, "utf8")).trim());
  const gd = gm?.[1] && path.isAbsolute(gm[1]) ? await fs.realpath(gm[1]).catch(() => "") : "";
  const cd = gd ? await fs.stat(path.join(gd, "commondir")).catch(() => null) : null;
  if (!gd || isInsideRoot(root, gd) || !cd?.isFile()) throw valE("Tampered worktree .git pointer");
  const es = (await git(["status", "--porcelain=v1", "-z", "-uall"], root)).split("\0");
  const files = new Set<string>();
  for (let i = 0; i < es.length; i += 1) {
    const e = es[i] ?? "";
    if (e.length < 4) continue;
    files.add(e.slice(3).replace(/\/+$/, ""));
    if (/[RC]/.test(e.slice(0, 2))) files.add((es[++i] ?? "").replace(/\/+$/, ""));
  }
  const changedFiles = [...files].filter(Boolean).sort();
  const rtArg = toRuntimeBlockArg(opts?.manifest);
  const runtimeBlocked = changedFiles.filter((rel) => isPathBlockedByRuntime(rel, rtArg));
  const bad = changedFiles.filter(
    (rel) => !matchesEditablePaths(rel, editable) || isPathBlockedByRuntime(rel, rtArg),
  );
  for (const rel of changedFiles) {
    let cur = root;
    for (const seg of rel.split("/").filter(Boolean)) {
      cur = path.join(cur, seg);
      const st = await fs.lstat(cur).catch(() => null);
      if (!st) break;
      if (!st.isSymbolicLink()) continue;
      const raw = await fs.readlink(cur);
      cur = await fs.realpath(cur).catch(() => path.resolve(path.dirname(cur), raw));
      if (!isInsideRoot(root, cur)) throw valE(`Symlink escapes worktree: ${rel}`);
      const tRel = path.relative(root, cur).replaceAll(path.sep, "/");
      if (tRel && (!matchesEditablePaths(tRel, editable) || isPathBlockedByRuntime(tRel, rtArg)))
        throw valE(`Symlink targets disallowed path: ${rel}`);
    }
  }
  if (runtimeBlocked.length) {
    throw valE(
      `Disallowed runtime.dockerfile edit(s): ${runtimeBlocked.join(", ")} (runtime.dockerfile is Judge-snapshotted and read-only to workers).`,
      {
        violations: bad,
        runtimeBlocked,
        editablePaths: [...editable],
      },
    );
  }
  if (bad.length) {
    const allowedDesc = editable.length ? editable.join(", ") : "(none)";
    throw valE(`Disallowed editable path(s): ${bad.join(", ")} (allowed: ${allowedDesc})`, {
      violations: bad,
      editablePaths: [...editable],
    });
  }
  if (!changedFiles.length) return { changedFiles: [], patch: "" };
  const idx = path.join(os.tmpdir(), `thermite-idx-${randomBytes(6).toString("hex")}`);
  try {
    const env = { GIT_INDEX_FILE: idx };
    await git(["read-tree", "HEAD"], root, env);
    await git(["add", "-A", "--", ...changedFiles], root, env);
    const dArgs = ["diff", "--no-ext-diff", "--no-textconv", "--cached", "--binary", "HEAD"];
    return { changedFiles, patch: await git(dArgs, root, env) };
  } finally {
    await fs.rm(idx, { force: true });
  }
}
export type SnapshotWorktreeOptions = R<
  WorktreeValidateOptions & {
    editablePaths: readonly string[];
    message?: string;
    author?: R<{ name: string; email: string }>;
  }
>;
export type SnapshotWorktreeResult = R<{
  commitRef: string;
  refName: string;
  changedFiles: string[];
  patch: string;
  dirty: boolean;
}>;
/**
 * Creates a temporary commit snapshot of a dirty (or clean) trial worktree under `refName`
 * without mutating `HEAD` or the worktree's index. Enforces `editable_paths` and immutable
 * `runtime.dockerfile` via `validateAndDiffWorktree`. Used by advisory `worker_preview` jobs.
 */
export async function snapshotWorktreeToRef(
  wtDir: string,
  refName: string,
  opts: SnapshotWorktreeOptions,
): Promise<SnapshotWorktreeResult> {
  if (
    !refName ||
    refName.startsWith("-") ||
    !refName.startsWith("refs/") ||
    refName.includes("..") ||
    refName.includes("\0")
  ) {
    throw valE(`Invalid snapshot ref name: ${refName}`);
  }
  const diff = await validateAndDiffWorktree(
    wtDir,
    opts.editablePaths,
    opts.manifest ? { manifest: opts.manifest } : undefined,
  );
  const root = await fs.realpath(wtDir);
  const headSha = (await git(["rev-parse", "HEAD"], root)).trim();
  if (!diff.changedFiles.length) {
    await git(["update-ref", refName, headSha], root);
    return { commitRef: headSha, refName, changedFiles: [], patch: "", dirty: false };
  }
  const idx = path.join(os.tmpdir(), `thermite-wip-idx-${randomBytes(6).toString("hex")}`);
  try {
    const [n, m] = [opts.author?.name ?? "Thermite", opts.author?.email ?? "thermite@local"];
    const env = {
      GIT_INDEX_FILE: idx,
      GIT_AUTHOR_NAME: n,
      GIT_AUTHOR_EMAIL: m,
      GIT_COMMITTER_NAME: n,
      GIT_COMMITTER_EMAIL: m,
    };
    await git(["read-tree", "HEAD"], root, env);
    await git(["add", "-A", "--", ...diff.changedFiles], root, env);
    const tree = (await git(["write-tree"], root, env)).trim();
    const commitRef = (
      await git(
        ["commit-tree", tree, "-p", headSha, "-m", opts.message ?? "wip preview snapshot"],
        root,
        env,
      )
    ).trim();
    await git(["update-ref", refName, commitRef], root);
    return {
      commitRef,
      refName,
      changedFiles: diff.changedFiles,
      patch: diff.patch,
      dirty: true,
    };
  } finally {
    await fs.rm(idx, { force: true });
  }
}
export async function commitTrialChanges(wtDir: string, opts: CommitTrialOptions) {
  const diff = await validateAndDiffWorktree(
    wtDir,
    opts.editablePaths,
    opts.manifest ? { manifest: opts.manifest } : undefined,
  );
  if (!diff.changedFiles.length) throw valE("No changes to commit");
  const root = await fs.realpath(wtDir);
  await git(["add", "-A", "--", ...diff.changedFiles], root);
  const [n, m] = [opts.author?.name ?? "Thermite", opts.author?.email ?? "thermite@local"];
  const a = { GIT_AUTHOR_NAME: n, GIT_AUTHOR_EMAIL: m };
  const c = { GIT_COMMITTER_NAME: n, GIT_COMMITTER_EMAIL: m };
  await git(["commit", "-m", opts.message], root, { ...a, ...c });
  return { commitRef: (await git(["rev-parse", "HEAD"], root)).trim(), ...diff };
}
export async function cleanupRunAlternates(
  mirrorsDir: string,
  runId: string,
  cleanOpts?: CleanupRunAlternatesOptions,
): Promise<number> {
  const base = path.resolve(mirrorsDir);
  const keepRef = runAlternatesKeepRefName(runId);
  const keepPrefix = `${keepRef}/`;
  const cacheRoot = path.resolve(base, "cache");
  const runRepoDir = resolveRunBareRepoPath(base, runId);
  const candidateCaches = new Set<string>();

  if (cleanOpts?.mirrorKey) {
    checkId(cleanOpts.mirrorKey, "mirrorKey");
    const explicitCache = path.resolve(cacheRoot, `${cleanOpts.mirrorKey}.git`);
    if (isInsideRoot(cacheRoot, explicitCache)) candidateCaches.add(explicitCache);
  }

  const alternatesFile = path.join(runRepoDir, "objects", "info", "alternates");
  const rawAlternates = await fs.readFile(alternatesFile, "utf8").catch(() => "");
  for (const line of rawAlternates.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const objectsPath = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(path.join(runRepoDir, "objects"), trimmed);
    const cacheRepo = path.dirname(objectsPath);
    if (isInsideRoot(cacheRoot, cacheRepo)) candidateCaches.add(cacheRepo);
  }

  const entries = await fs.readdir(cacheRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.endsWith(".git")) continue;
    const cacheRepo = path.resolve(cacheRoot, entry.name);
    if (isInsideRoot(cacheRoot, cacheRepo)) candidateCaches.add(cacheRepo);
  }

  let deleted = 0;
  for (const cacheRepo of candidateCaches) {
    if (!(await fs.stat(path.join(cacheRepo, "HEAD")).catch(() => null))?.isFile()) continue;
    const exact = await git(["--git-dir", cacheRepo, "rev-parse", "--verify", keepRef]).catch(
      () => "",
    );
    if (exact.trim()) {
      await git(["--git-dir", cacheRepo, "update-ref", "-d", keepRef]).catch(() => undefined);
      deleted += 1;
    }
    const nestedRaw = await git([
      "--git-dir",
      cacheRepo,
      "for-each-ref",
      "--format=%(refname)",
      keepPrefix,
    ]).catch(() => "");
    for (const line of nestedRaw.split(/\r?\n/)) {
      const refName = line.trim();
      if (!refName) continue;
      await git(["--git-dir", cacheRepo, "update-ref", "-d", refName]).catch(() => undefined);
      deleted += 1;
    }
  }

  if (cleanOpts?.removeRunRepo) {
    await fs.rm(runRepoDir, { recursive: true, force: true });
  }
  return deleted;
}

export function createWorktreeManager(opts: WorktreeManagerOptions) {
  const [mDir, wDir] = [path.resolve(opts.mirrorsDir), path.resolve(opts.worktreesDir)];
  const cacheRoot = path.resolve(mDir, "cache");
  const runsRoot = path.resolve(mDir, "runs");
  const gDir = (m: string, ...a: string[]) => git(["--git-dir", m, ...a]);
  const nonPruningRefs = [
    "+refs/heads/*:refs/remotes/origin/*",
    "+refs/heads/*:refs/heads/*",
    "+refs/tags/*:refs/tags/*",
  ];

  const resolveExistingMirrorDir = async (repoId: string): Promise<string> => {
    if (repoId.startsWith("runs/")) {
      const subId = repoId.slice("runs/".length);
      return resolveRunBareRepoPath(mDir, subId);
    }
    checkId(repoId, "repoId");
    const direct = path.resolve(mDir, `${repoId}.git`);
    if (!isInsideRoot(mDir, direct)) throw valE("Mirror escapes mirrorsDir");
    if ((await fs.stat(path.join(direct, "HEAD")).catch(() => null))?.isFile()) {
      return direct;
    }
    const perRun = path.resolve(runsRoot, `${repoId}.git`);
    if (
      isInsideRoot(runsRoot, perRun) &&
      (await fs.stat(path.join(perRun, "HEAD")).catch(() => null))?.isFile()
    ) {
      return perRun;
    }
    return direct;
  };

  const resolveCacheHead = async (
    cacheDir: string,
    preferredBranch?: string,
  ): Promise<{ branch: string; sha: string }> => {
    if (preferredBranch?.trim()) {
      const branch = checkBranchName(preferredBranch);
      const sha = (
        await gDir(cacheDir, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`).catch(
          () => "",
        )
      ).trim();
      if (sha) return { branch, sha };
    }
    const sym = (await gDir(cacheDir, "symbolic-ref", "HEAD").catch(() => "")).trim();
    if (sym.startsWith("refs/heads/")) {
      const branch = sym.slice("refs/heads/".length);
      const sha = (
        await gDir(cacheDir, "rev-parse", "--verify", `${sym}^{commit}`).catch(() => "")
      ).trim();
      if (sha) return { branch, sha };
    }
    for (const candidate of ["main", "master"]) {
      const sha = (
        await gDir(cacheDir, "rev-parse", "--verify", `refs/heads/${candidate}^{commit}`).catch(
          () => "",
        )
      ).trim();
      if (sha) return { branch: candidate, sha };
    }
    const first = (
      await gDir(
        cacheDir,
        "for-each-ref",
        "--count=1",
        "--format=%(refname) %(objectname)",
        "refs/heads/",
      ).catch(() => "")
    ).trim();
    if (first) {
      const sp = first.indexOf(" ");
      if (sp > 0) {
        const refName = first.slice(0, sp);
        const sha = first.slice(sp + 1).trim();
        if (refName.startsWith("refs/heads/") && sha) {
          return { branch: refName.slice("refs/heads/".length), sha };
        }
      }
    }
    throw valE("Upstream repository has no commit refs to mirror.");
  };

  const syncUpstreamCache = async (
    src: string,
    mirrorOpts?: EnsureBareMirrorOptions,
  ): Promise<{ cacheDir: string; mirrorKey: string }> => {
    const validated = validateSafeRepoUrl(src);
    if (!validated.ok) throw valE(validated.error);
    const mirrorKey = computeMirrorCacheKey(src, mirrorOpts?.gitCredentialId);
    await fs.mkdir(cacheRoot, { recursive: true });
    const cacheDir = path.resolve(cacheRoot, `${mirrorKey}.git`);
    if (!isInsideRoot(cacheRoot, cacheDir)) throw valE("Cache mirror escapes mirrorsDir");
    const auth = opts.resolveAuth ? await opts.resolveAuth(src, mirrorOpts?.gitCredentialId) : null;
    const allowLoopback = mirrorOpts?.allowLoopback ?? opts.allowLoopback;

    if ((await fs.stat(path.join(cacheDir, "HEAD")).catch(() => null))?.isFile()) {
      await gDir(cacheDir, "remote", "set-url", "origin", "--", src);
      await runGitWithAuth(["--git-dir", cacheDir, "fetch", "origin", ...nonPruningRefs], {
        remoteUrl: src,
        auth,
        allowLoopback,
      });
    } else {
      await runGitWithAuth(["clone", "--bare", "--", src, cacheDir], {
        remoteUrl: src,
        auth,
        allowLoopback,
      });
      await runGitWithAuth(
        ["--git-dir", cacheDir, "fetch", "origin", "+refs/heads/*:refs/remotes/origin/*"],
        {
          remoteUrl: src,
          auth,
          allowLoopback,
        },
      ).catch(() => undefined);
    }

    // Protect shared object cache against background GC and pruning while alternates depend on it.
    await gDir(cacheDir, "config", "gc.auto", "0");
    await gDir(cacheDir, "config", "gc.pruneExpire", "never");
    return { cacheDir, mirrorKey };
  };

  const ensureAlternatesRunRepo = async (
    mode: "internal_mirror" | "remote_push",
    runId: string,
    src: string,
    mirrorOpts?: EnsureRunMirrorOptions,
  ): Promise<RunBareRepoResult> => {
    const runRepoDir = resolveRunBareRepoPath(mDir, runId);
    const { cacheDir, mirrorKey } = await syncUpstreamCache(src, mirrorOpts);
    const { branch, sha } = await resolveCacheHead(cacheDir, mirrorOpts?.branch);

    // Pin keep-ref in the cache BEFORE wiring alternates so git gc --prune=now cannot collect objects.
    const keepRef = runAlternatesKeepRefName(runId);
    await gDir(cacheDir, "update-ref", keepRef, sha);

    await fs.mkdir(runsRoot, { recursive: true });
    const alreadyExists = Boolean(
      (await fs.stat(path.join(runRepoDir, "HEAD")).catch(() => null))?.isFile(),
    );
    if (!alreadyExists) {
      await git(["init", "--bare", "--quiet", "--", runRepoDir]);
    }

    const alternatesDir = path.join(runRepoDir, "objects", "info");
    await fs.mkdir(alternatesDir, { recursive: true });
    await fs.writeFile(
      path.join(alternatesDir, "alternates"),
      `${path.join(cacheDir, "objects")}\n`,
      "utf8",
    );

    if (!alreadyExists) {
      await gDir(runRepoDir, "update-ref", `refs/heads/${branch}`, sha);
      await gDir(runRepoDir, "symbolic-ref", "HEAD", `refs/heads/${branch}`);
    }

    if (mode === "remote_push") {
      await gDir(runRepoDir, "update-ref", `refs/remotes/origin/${branch}`, sha);
      const hasOrigin = await gDir(runRepoDir, "remote", "get-url", "origin").then(
        () => true,
        () => false,
      );
      if (hasOrigin) {
        await gDir(runRepoDir, "remote", "set-url", "origin", "--", src);
      } else {
        await gDir(runRepoDir, "remote", "add", "origin", "--", src);
      }
    }

    const baseCommit =
      (await gDir(runRepoDir, "rev-parse", "--verify", "HEAD^{commit}").catch(() => "")).trim() ||
      sha;

    return {
      runId,
      repoId: runId,
      bareRepoPath: runRepoDir,
      mirrorDir: runRepoDir,
      gitMode: mode,
      baseCommit,
      branch,
      cacheDir,
      mirrorKey,
      keepRef,
    };
  };

  const initManagedRunRepo = async (
    runId: string,
    initOpts: InitManagedRunRepoOptions,
  ): Promise<RunBareRepoResult> => {
    const runRepoDir = resolveRunBareRepoPath(mDir, runId);
    const branch = checkBranchName(initOpts.branch ?? "main");
    await fs.mkdir(runsRoot, { recursive: true });

    if ((await fs.stat(path.join(runRepoDir, "HEAD")).catch(() => null))?.isFile()) {
      const sym = (await gDir(runRepoDir, "symbolic-ref", "HEAD").catch(() => "")).trim();
      const existingBranch = sym.startsWith("refs/heads/")
        ? sym.slice("refs/heads/".length)
        : branch;
      const baseCommit = (
        await gDir(runRepoDir, "rev-parse", "--verify", "HEAD^{commit}").catch(() => "")
      ).trim();
      if (baseCommit) {
        return {
          runId,
          repoId: runId,
          bareRepoPath: runRepoDir,
          mirrorDir: runRepoDir,
          gitMode: "internal_managed",
          baseCommit,
          branch: existingBranch,
        };
      }
    }

    await git(["init", "--bare", "--quiet", `--initial-branch=${branch}`, "--", runRepoDir]);
    const seedTmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-managed-repo-"));
    try {
      const [authorName, authorEmail] = [
        initOpts.author?.name ?? "Thermite",
        initOpts.author?.email ?? "thermite@local",
      ];
      const commitEnv = {
        GIT_AUTHOR_NAME: authorName,
        GIT_AUTHOR_EMAIL: authorEmail,
        GIT_COMMITTER_NAME: authorName,
        GIT_COMMITTER_EMAIL: authorEmail,
      };
      await git(["init", "--quiet", `--initial-branch=${branch}`, "--", seedTmp]);
      const scrubbedYaml = scrubGitOutput(initOpts.campaignYaml);
      const readme =
        initOpts.readme ??
        `# Thermite Managed Run Repository\n\nAuto-initialized for run \`${runId}\`.\n`;
      await fs.writeFile(path.join(seedTmp, "thermite.yaml"), scrubbedYaml, "utf8");
      await fs.writeFile(path.join(seedTmp, "README.md"), readme, "utf8");
      await git(["add", "thermite.yaml", "README.md"], seedTmp);
      await git(
        ["commit", "-m", `Initialize managed run repository (${runId})`],
        seedTmp,
        commitEnv,
      );
      await git(["push", "--", runRepoDir, `HEAD:refs/heads/${branch}`], seedTmp);
      await gDir(runRepoDir, "symbolic-ref", "HEAD", `refs/heads/${branch}`);
      const baseCommit = (await gDir(runRepoDir, "rev-parse", "--verify", "HEAD^{commit}")).trim();
      return {
        runId,
        repoId: runId,
        bareRepoPath: runRepoDir,
        mirrorDir: runRepoDir,
        gitMode: "internal_managed",
        baseCommit,
        branch,
      };
    } finally {
      await fs.rm(seedTmp, { recursive: true, force: true });
    }
  };

  return {
    resolveRunBareRepoPath(runId: string) {
      return resolveRunBareRepoPath(mDir, runId);
    },
    resolveCacheMirrorPath(mirrorKey: string) {
      checkId(mirrorKey, "mirrorKey");
      const cacheDir = path.resolve(cacheRoot, `${mirrorKey}.git`);
      if (!isInsideRoot(cacheRoot, cacheDir)) throw valE("Cache mirror escapes mirrorsDir");
      return cacheDir;
    },
    initManagedRunRepo,
    ensureInternalMirrorRunRepo(runId: string, src: string, mirrorOpts?: EnsureRunMirrorOptions) {
      return ensureAlternatesRunRepo("internal_mirror", runId, src, mirrorOpts);
    },
    ensureRemotePushRunRepo(runId: string, src: string, mirrorOpts?: EnsureRunMirrorOptions) {
      return ensureAlternatesRunRepo("remote_push", runId, src, mirrorOpts);
    },
    ensureRunRepo(req: EnsureRunRepoOptions) {
      if (req.mode === "internal_managed") {
        return initManagedRunRepo(req.runId, {
          campaignYaml: req.campaignYaml ?? "",
          readme: req.readme,
          branch: req.branch,
          author: req.author,
        });
      }
      const remoteUrl = req.remoteUrl?.trim();
      if (!remoteUrl) {
        throw valE(`remoteUrl is required for gitMode "${req.mode}".`);
      }
      return ensureAlternatesRunRepo(req.mode, req.runId, remoteUrl, {
        branch: req.branch,
        campaignId: req.campaignId,
        gitCredentialId: req.gitCredentialId,
        allowLoopback: req.allowLoopback,
      });
    },
    releaseAlternatesKeepRef(runId: string, mirrorKey?: string) {
      return cleanupRunAlternates(mDir, runId, mirrorKey ? { mirrorKey } : undefined);
    },
    cleanupRunAlternates(runId: string, cleanOpts?: CleanupRunAlternatesOptions) {
      return cleanupRunAlternates(mDir, runId, cleanOpts);
    },
    async ensureBareMirror(repoId: string, src: string, mirrorOpts?: EnsureBareMirrorOptions) {
      checkId(repoId, "repoId");
      const validated = validateSafeRepoUrl(src);
      if (!validated.ok) throw valE(validated.error);
      await fs.mkdir(mDir, { recursive: true });
      const mirrorDir = path.resolve(mDir, `${repoId}.git`);
      if (!isInsideRoot(mDir, mirrorDir)) throw valE("Mirror escapes mirrorsDir");
      const auth = opts.resolveAuth
        ? await opts.resolveAuth(src, mirrorOpts?.gitCredentialId)
        : null;
      const allowLoopback = mirrorOpts?.allowLoopback ?? opts.allowLoopback;
      if ((await fs.stat(path.join(mirrorDir, "HEAD")).catch(() => null))?.isFile()) {
        await gDir(mirrorDir, "remote", "set-url", "origin", "--", src);
        await runGitWithAuth(["--git-dir", mirrorDir, "fetch", "origin", ...nonPruningRefs], {
          remoteUrl: src,
          auth,
          allowLoopback,
        });
      } else {
        await runGitWithAuth(["clone", "--bare", "--", src, mirrorDir], {
          remoteUrl: src,
          auth,
          allowLoopback,
        });
        await runGitWithAuth(
          ["--git-dir", mirrorDir, "fetch", "origin", "+refs/heads/*:refs/remotes/origin/*"],
          {
            remoteUrl: src,
            auth,
            allowLoopback,
          },
        ).catch(() => undefined);
      }
      return { repoId, mirrorDir };
    },
    async createTrialWorktree(req: TrialWorktreeRequest) {
      checkId(req.trialId, "trialId");
      const ref = req.ref ?? "HEAD";
      if (!ref || ref.startsWith("-") || ref.includes("\0")) throw valE(`Invalid git ref: ${ref}`);
      await fs.mkdir(wDir, { recursive: true });
      const [m, wt] = [await resolveExistingMirrorDir(req.repoId), path.resolve(wDir, req.trialId)];
      if (!isInsideRoot(wDir, wt)) throw valE("Worktree escapes worktreesDir");
      await gDir(m, "worktree", "add", "--detach", wt, ref);
      const baseCommit = (await git(["rev-parse", "HEAD"], wt)).trim();
      const destroy = async () => {
        await gDir(m, "worktree", "remove", "--force", wt).catch(() => undefined);
        await gDir(m, "worktree", "prune").catch(() => undefined);
        await fs.rm(wt, { recursive: true, force: true });
      };
      return { worktreeDir: wt, baseCommit, destroy };
    },
    async pinAttemptRef(repoId: string, runId: string, attemptId: string, commitRef: string) {
      if (!commitRef || commitRef.startsWith("-") || commitRef.includes("\0")) {
        throw valE(`Invalid commit ref: ${commitRef}`);
      }
      const mirrorDir = await resolveExistingMirrorDir(repoId);
      const refName = runAttemptRefName(runId, attemptId);
      await gDir(mirrorDir, "update-ref", refName, commitRef);
      return refName;
    },
    async pinFrontierRef(repoId: string, runId: string, laneId: string, commitRef: string) {
      if (!commitRef || commitRef.startsWith("-") || commitRef.includes("\0")) {
        throw valE(`Invalid commit ref: ${commitRef}`);
      }
      const mirrorDir = await resolveExistingMirrorDir(repoId);
      const refName = runFrontierRefName(runId, laneId);
      await gDir(mirrorDir, "update-ref", refName, commitRef);
      return refName;
    },
    async cleanupRunRefs(
      repoId: string,
      runId: string,
      cleanOpts?: R<{
        preserveAttemptIds?: readonly string[];
        preserveCommitRefs?: readonly string[];
      }>,
    ) {
      const mirrorDir = await resolveExistingMirrorDir(repoId);
      if (!(await fs.stat(path.join(mirrorDir, "HEAD")).catch(() => null))?.isFile()) return 0;
      const prefix = runRefsPrefix(runId);
      const keepRefs = new Set<string>(
        (cleanOpts?.preserveAttemptIds ?? []).map((aid) => runAttemptRefName(runId, aid)),
      );
      const keepCommits = new Set<string>(
        (cleanOpts?.preserveCommitRefs ?? []).map((c) => c.trim()).filter(Boolean),
      );
      const raw = await gDir(
        mirrorDir,
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        prefix,
      ).catch(() => "");
      let deleted = 0;
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const spaceIdx = trimmed.indexOf(" ");
        if (spaceIdx <= 0) continue;
        const refName = trimmed.slice(0, spaceIdx);
        const obj = trimmed.slice(spaceIdx + 1).trim();
        if (keepRefs.has(refName)) continue;
        if (refName.includes("/attempts/") && keepCommits.has(obj)) continue;
        await gDir(mirrorDir, "update-ref", "-d", refName).catch(() => undefined);
        deleted += 1;
      }
      return deleted;
    },
    async resolveCommitSha(repoId: string, ref = "HEAD") {
      if (!ref || ref.startsWith("-") || ref.includes("\0")) return null;
      let mirrorDir: string;
      try {
        mirrorDir = await resolveExistingMirrorDir(repoId);
      } catch {
        return null;
      }
      const out = await gDir(mirrorDir, "rev-parse", "--verify", `${ref}^{commit}`).catch(() => "");
      return out.trim() || null;
    },
    async removeBareMirror(repoId: string) {
      const mirrorDir = await resolveExistingMirrorDir(repoId);
      await fs.rm(mirrorDir, { recursive: true, force: true });
    },
    async readUnifiedDiff(repoId: string, baseRef: string, headRef: string, maxBytes = 65_536) {
      if (
        !baseRef ||
        !headRef ||
        baseRef.startsWith("-") ||
        headRef.startsWith("-") ||
        baseRef.includes("\0") ||
        headRef.includes("\0")
      ) {
        return null;
      }
      let mirrorDir: string;
      try {
        mirrorDir = await resolveExistingMirrorDir(repoId);
      } catch {
        return null;
      }
      const out = await gDir(
        mirrorDir,
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        baseRef,
        headRef,
      ).catch(() => "");
      if (!out) return "";
      if (Buffer.byteLength(out, "utf8") <= maxBytes) return out;
      return `${out.slice(0, Math.max(256, maxBytes - 64))}\n... [diff truncated at ${maxBytes} bytes]`;
    },
    async diffStat(repoId: string, baseRef: string, headRef: string) {
      if (
        !baseRef ||
        !headRef ||
        baseRef.startsWith("-") ||
        headRef.startsWith("-") ||
        baseRef.includes("\0") ||
        headRef.includes("\0")
      ) {
        return null;
      }
      let mirrorDir: string;
      try {
        mirrorDir = await resolveExistingMirrorDir(repoId);
      } catch {
        return null;
      }
      const out = await gDir(
        mirrorDir,
        "diff",
        "--stat",
        "--no-color",
        "--no-ext-diff",
        baseRef,
        headRef,
      ).catch(() => "");
      const trimmed = out.trim();
      return trimmed ? trimmed.slice(0, 2048) : null;
    },
    async diffChangedFiles(repoId: string, baseRef: string, headRef: string) {
      if (
        !baseRef ||
        !headRef ||
        baseRef.startsWith("-") ||
        headRef.startsWith("-") ||
        baseRef.includes("\0") ||
        headRef.includes("\0")
      ) {
        return null;
      }
      let mirrorDir: string;
      try {
        mirrorDir = await resolveExistingMirrorDir(repoId);
      } catch {
        return null;
      }
      const out = await gDir(
        mirrorDir,
        "diff",
        "--name-only",
        "--no-color",
        "--no-ext-diff",
        baseRef,
        headRef,
      ).catch(() => null);
      if (out === null) return null;
      return out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    },
  };
}
