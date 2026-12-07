import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isPathBlockedByRuntime } from "@thermite/core/campaign";
import { ThermiteError } from "@thermite/core/errors";
import { validateSafeRepoUrl } from "@thermite/core/git";
import type { CampaignRuntimeSpec } from "@thermite/core/machine";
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
export function createWorktreeManager(opts: WorktreeManagerOptions) {
  const [mDir, wDir] = [path.resolve(opts.mirrorsDir), path.resolve(opts.worktreesDir)];
  const gDir = (m: string, ...a: string[]) => git(["--git-dir", m, ...a]);
  const refs = ["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"];
  return {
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
        await runGitWithAuth(["--git-dir", mirrorDir, "fetch", "--prune", "origin", ...refs], {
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
      }
      return { repoId, mirrorDir };
    },
    async createTrialWorktree(req: TrialWorktreeRequest) {
      checkId(req.repoId, "repoId");
      checkId(req.trialId, "trialId");
      const ref = req.ref ?? "HEAD";
      if (!ref || ref.startsWith("-") || ref.includes("\0")) throw valE(`Invalid git ref: ${ref}`);
      await fs.mkdir(wDir, { recursive: true });
      const [m, wt] = [path.resolve(mDir, `${req.repoId}.git`), path.resolve(wDir, req.trialId)];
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
      checkId(repoId, "repoId");
      if (!commitRef || commitRef.startsWith("-") || commitRef.includes("\0")) {
        throw valE(`Invalid commit ref: ${commitRef}`);
      }
      const mirrorDir = path.resolve(mDir, `${repoId}.git`);
      if (!isInsideRoot(mDir, mirrorDir)) throw valE("Mirror escapes mirrorsDir");
      const refName = runAttemptRefName(runId, attemptId);
      await gDir(mirrorDir, "update-ref", refName, commitRef);
      return refName;
    },
    async pinFrontierRef(repoId: string, runId: string, laneId: string, commitRef: string) {
      checkId(repoId, "repoId");
      if (!commitRef || commitRef.startsWith("-") || commitRef.includes("\0")) {
        throw valE(`Invalid commit ref: ${commitRef}`);
      }
      const mirrorDir = path.resolve(mDir, `${repoId}.git`);
      if (!isInsideRoot(mDir, mirrorDir)) throw valE("Mirror escapes mirrorsDir");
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
      checkId(repoId, "repoId");
      const mirrorDir = path.resolve(mDir, `${repoId}.git`);
      if (!isInsideRoot(mDir, mirrorDir)) throw valE("Mirror escapes mirrorsDir");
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
      checkId(repoId, "repoId");
      if (!ref || ref.startsWith("-") || ref.includes("\0")) return null;
      const mirrorDir = path.resolve(mDir, `${repoId}.git`);
      if (!isInsideRoot(mDir, mirrorDir)) return null;
      const out = await gDir(mirrorDir, "rev-parse", "--verify", `${ref}^{commit}`).catch(() => "");
      return out.trim() || null;
    },
    async removeBareMirror(repoId: string) {
      checkId(repoId, "repoId");
      const mirrorDir = path.resolve(mDir, `${repoId}.git`);
      if (!isInsideRoot(mDir, mirrorDir)) throw valE("Mirror escapes mirrorsDir");
      await fs.rm(mirrorDir, { recursive: true, force: true });
    },
    async readUnifiedDiff(repoId: string, baseRef: string, headRef: string, maxBytes = 65_536) {
      checkId(repoId, "repoId");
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
      const mirrorDir = path.resolve(mDir, `${repoId}.git`);
      if (!isInsideRoot(mDir, mirrorDir)) return null;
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
      checkId(repoId, "repoId");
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
      const mirrorDir = path.resolve(mDir, `${repoId}.git`);
      if (!isInsideRoot(mDir, mirrorDir)) return null;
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
  };
}
