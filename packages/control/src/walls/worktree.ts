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
export function runWipDraftRefName(runId: string, laneId: string): string {
  return `refs/thermite/runs/${refSegment(runId, "runId")}/draft/${refSegment(laneId, "laneId")}`;
}
export function runShelvedWipRefName(runId: string, laneId: string, seq: number | string): string {
  return `refs/thermite/runs/${refSegment(runId, "runId")}/shelved/${refSegment(laneId, "laneId")}/${refSegment(String(seq), "seq")}`;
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
const checkRefName = (refName: string, label: string): string => {
  if (
    !refName ||
    refName.startsWith("-") ||
    !refName.startsWith("refs/") ||
    refName.includes("..") ||
    refName.includes("//") ||
    refName.includes("\\") ||
    refName.includes("\0") ||
    /\s/.test(refName) ||
    refName.split("/").some((seg) => !seg || seg === "." || seg === ".." || seg.endsWith(".lock"))
  ) {
    throw valE(`Invalid ${label}: ${refName}`);
  }
  return refName;
};
const checkCommitish = (ref: string, label: string): string => {
  if (!ref || ref.startsWith("-") || ref.includes("\0") || /\s/.test(ref)) {
    throw valE(`Invalid ${label}: ${ref}`);
  }
  return ref;
};
const buildCommitEnv = (author?: R<{ name: string; email: string }>) => {
  const [n, m] = [author?.name ?? "Thermite", author?.email ?? "thermite@local"];
  return {
    GIT_AUTHOR_NAME: n,
    GIT_AUTHOR_EMAIL: m,
    GIT_COMMITTER_NAME: n,
    GIT_COMMITTER_EMAIL: m,
  };
};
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
const gitRaw = async (
  args: readonly string[],
  cwd?: string,
  env?: R<Record<string, string>>,
): Promise<{ code: number; stdout: string; stderr: string }> => {
  const e = { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env };
  const o = { cwd, timeout: 60_000, maxBuffer: 32 * 1024 * 1024, env: e };
  try {
    const res = await execFileP("git", [...GSAFE, ...args], o);
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err: unknown) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      typeof err.code === "number" &&
      "stdout" in err &&
      typeof err.stdout === "string"
    ) {
      return {
        code: err.code,
        stdout: err.stdout,
        stderr: "stderr" in err && typeof err.stderr === "string" ? err.stderr : "",
      };
    }
    const se = err instanceof Error && "stderr" in err ? String(err.stderr) : "";
    const raw = se.trim() || (err instanceof Error ? err.message : String(err));
    throw new ThermiteError("INTERNAL", `git ${args[0] ?? ""} failed: ${scrubGitOutput(raw)}`);
  }
};
const resolveCommit = async (root: string, ref: string, label: string) =>
  (await git(["rev-parse", "--verify", `${checkCommitish(ref, label)}^{commit}`], root)).trim();
const commitTreeToRef = async (
  root: string,
  treeHash: string,
  parentSha: string,
  message: string,
  opts?: R<{ refName?: string; author?: R<{ name: string; email: string }> }>,
): Promise<string> => {
  const commitRef = (
    await git(
      ["commit-tree", treeHash, "-p", parentSha, "-m", message],
      root,
      buildCommitEnv(opts?.author),
    )
  ).trim();
  if (opts?.refName) await git(["update-ref", opts.refName, commitRef], root);
  return commitRef;
};
async function withTempIndex<T>(
  prefix: string,
  fn: (env: R<Record<string, string>>) => Promise<T>,
): Promise<T> {
  const idx = path.join(os.tmpdir(), `${prefix}-${randomBytes(6).toString("hex")}`);
  try {
    return await fn({ GIT_INDEX_FILE: idx });
  } finally {
    await fs.rm(idx, { force: true });
  }
}
const diffTreePaths = async (root: string, fromTree: string, toTree: string, filter?: string) =>
  parseNulPathList(
    await git(
      [
        "diff-tree",
        "-r",
        "--no-renames",
        "--no-commit-id",
        "--name-only",
        ...(filter ? [`--diff-filter=${filter}`] : []),
        "-z",
        fromTree,
        toTree,
      ],
      root,
    ),
  );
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
async function assertValidWorktreeRoot(wtDir: string): Promise<string> {
  const root = await fs.realpath(wtDir);
  const gp = path.join(root, ".git");
  const gst = await fs.lstat(gp).catch(() => null);
  if (!gst?.isFile()) throw valE("Tampered or missing worktree .git pointer");
  const gm = /^gitdir: ([^\r\n\0]+)$/.exec((await fs.readFile(gp, "utf8")).trim());
  const gd = gm?.[1] && path.isAbsolute(gm[1]) ? await fs.realpath(gm[1]).catch(() => "") : "";
  const cd = gd ? await fs.stat(path.join(gd, "commondir")).catch(() => null) : null;
  if (!gd || isInsideRoot(root, gd) || !cd?.isFile()) throw valE("Tampered worktree .git pointer");
  return root;
}
function parsePorcelainStatusZ(raw: string): string[] {
  const es = raw.split("\0");
  const files = new Set<string>();
  for (let i = 0; i < es.length; i += 1) {
    const e = es[i] ?? "";
    if (e.length < 4) continue;
    files.add(e.slice(3).replace(/\/+$/, ""));
    if (/[RC]/.test(e.slice(0, 2))) files.add((es[++i] ?? "").replace(/\/+$/, ""));
  }
  return [...files].filter(Boolean).sort();
}
function parseNulPathList(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split("\0")
        .map((p) => p.replace(/\/+$/, ""))
        .filter(Boolean),
    ),
  ].sort();
}
type PathViolationReport = R<{
  runtimeBlocked: string[];
  pathDisallowed: string[];
  symlinkEscapes: string[];
  symlinkDisallowed: string[];
  symlinkViolations: string[];
  disallowedFiles: string[];
}>;
async function checkWorktreePathViolations(
  root: string,
  files: readonly string[],
  editable: readonly string[],
  opts?: WorktreeValidateOptions,
): Promise<PathViolationReport> {
  const rtArg = toRuntimeBlockArg(opts?.manifest);
  const runtimeBlocked: string[] = [];
  const pathDisallowed: string[] = [];
  const symlinkEscapes: string[] = [];
  const symlinkDisallowed: string[] = [];
  for (const rel of files) {
    const isRtBlocked = isPathBlockedByRuntime(rel, rtArg);
    if (isRtBlocked) runtimeBlocked.push(rel);
    if (!matchesEditablePaths(rel, editable) || isRtBlocked) pathDisallowed.push(rel);
    let cur = root;
    for (const seg of rel.split("/").filter(Boolean)) {
      cur = path.join(cur, seg);
      const st = await fs.lstat(cur).catch(() => null);
      if (!st) break;
      if (!st.isSymbolicLink()) continue;
      const raw = await fs.readlink(cur);
      cur = await fs.realpath(cur).catch(() => path.resolve(path.dirname(cur), raw));
      if (!isInsideRoot(root, cur)) {
        symlinkEscapes.push(rel);
        break;
      }
      const tRel = path.relative(root, cur).replaceAll(path.sep, "/");
      if (tRel && (!matchesEditablePaths(tRel, editable) || isPathBlockedByRuntime(tRel, rtArg))) {
        symlinkDisallowed.push(rel);
        break;
      }
    }
  }
  const symlinkViolations = [...new Set([...symlinkEscapes, ...symlinkDisallowed])].sort();
  const disallowedFiles = [
    ...new Set([...pathDisallowed, ...runtimeBlocked, ...symlinkViolations]),
  ].sort();
  return {
    runtimeBlocked: [...new Set(runtimeBlocked)].sort(),
    pathDisallowed: [...new Set(pathDisallowed)].sort(),
    symlinkEscapes: [...new Set(symlinkEscapes)].sort(),
    symlinkDisallowed: [...new Set(symlinkDisallowed)].sort(),
    symlinkViolations,
    disallowedFiles,
  };
}
function throwPathViolations(report: PathViolationReport, editable: readonly string[]): void {
  if (report.symlinkEscapes.length) {
    throw valE(`Symlink escapes worktree: ${report.symlinkEscapes[0]}`);
  }
  if (report.symlinkDisallowed.length) {
    throw valE(`Symlink targets disallowed path: ${report.symlinkDisallowed[0]}`);
  }
  if (report.runtimeBlocked.length) {
    throw valE(
      `Disallowed runtime.dockerfile edit(s): ${report.runtimeBlocked.join(", ")} (runtime.dockerfile is Judge-snapshotted and read-only to workers).`,
      {
        violations: report.disallowedFiles,
        runtimeBlocked: report.runtimeBlocked,
        editablePaths: [...editable],
      },
    );
  }
  if (report.disallowedFiles.length) {
    const allowedDesc = editable.length ? editable.join(", ") : "(none)";
    throw valE(
      `Disallowed editable path(s): ${report.disallowedFiles.join(", ")} (allowed: ${allowedDesc})`,
      {
        violations: report.disallowedFiles,
        editablePaths: [...editable],
      },
    );
  }
}
export type WorktreeTreeStateOptions = R<
  WorktreeValidateOptions & {
    editablePaths: readonly string[];
    baseCommitRef?: string;
    includePatch?: boolean;
  }
>;
export type WorktreeTreeState = R<{
  ok: boolean;
  headSha: string;
  baseCommitRef: string;
  treeHash: string;
  changedFiles: string[];
  disallowedFiles: string[];
  runtimeBlocked: string[];
  symlinkViolations: string[];
  patch: string;
  dirty: boolean;
  hasUncommittedChanges: boolean;
}>;
async function computeWorktreeTreeStateInternal(
  root: string,
  opts: WorktreeTreeStateOptions,
): Promise<{
  state: WorktreeTreeState;
  report: PathViolationReport;
  worktreeFiles: string[];
  baseToHeadFiles: string[];
}> {
  const headSha = (await git(["rev-parse", "HEAD"], root)).trim();
  const headTreeHash = (await git(["rev-parse", "HEAD^{tree}"], root)).trim();
  const baseSha = opts.baseCommitRef
    ? await resolveCommit(root, opts.baseCommitRef, "baseCommitRef")
    : headSha;
  // --no-optional-locks / GIT_OPTIONAL_LOCKS=0 keeps real .git/index bytes untouched.
  const worktreeFiles = parsePorcelainStatusZ(
    await git(["--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall"], root, {
      GIT_OPTIONAL_LOCKS: "0",
    }),
  );
  const baseToHeadFiles =
    baseSha === headSha
      ? []
      : parseNulPathList(await git(["diff", "--name-only", "-z", baseSha, headSha], root));
  const candidateFiles = [...new Set([...worktreeFiles, ...baseToHeadFiles])].sort();
  const report = await checkWorktreePathViolations(root, candidateFiles, opts.editablePaths, opts);
  const base = { headSha, baseCommitRef: baseSha };
  if (report.disallowedFiles.length > 0) {
    return {
      state: {
        ...base,
        ok: false,
        treeHash: headTreeHash,
        changedFiles: candidateFiles,
        disallowedFiles: report.disallowedFiles,
        runtimeBlocked: report.runtimeBlocked,
        symlinkViolations: report.symlinkViolations,
        patch: "",
        dirty: candidateFiles.length > 0,
        hasUncommittedChanges: worktreeFiles.length > 0,
      },
      report,
      worktreeFiles,
      baseToHeadFiles,
    };
  }
  const cleanViolations = { disallowedFiles: [], runtimeBlocked: [], symlinkViolations: [] };
  if (!worktreeFiles.length) {
    const patch =
      baseToHeadFiles.length > 0 && opts.includePatch !== false
        ? await git(["diff", "--no-ext-diff", "--no-textconv", "--binary", baseSha, headSha], root)
        : "";
    return {
      state: {
        ...base,
        ...cleanViolations,
        ok: true,
        treeHash: headTreeHash,
        changedFiles: baseToHeadFiles,
        patch,
        dirty: baseToHeadFiles.length > 0,
        hasUncommittedChanges: false,
      },
      report,
      worktreeFiles,
      baseToHeadFiles,
    };
  }
  const state = await withTempIndex("thermite-tree-idx", async (env) => {
    await git(["read-tree", "HEAD"], root, env);
    await git(["add", "-A", "--", ...worktreeFiles], root, env);
    const treeHash = (await git(["write-tree"], root, env)).trim();
    const changedFiles = parseNulPathList(
      await git(["diff", "--cached", "--name-only", "-z", baseSha], root, env),
    );
    const patch =
      changedFiles.length > 0 && opts.includePatch !== false
        ? await git(
            ["diff", "--no-ext-diff", "--no-textconv", "--cached", "--binary", baseSha],
            root,
            env,
          )
        : "";
    return {
      ...base,
      ...cleanViolations,
      ok: true,
      treeHash,
      changedFiles,
      patch,
      dirty: changedFiles.length > 0,
      hasUncommittedChanges: treeHash !== headTreeHash,
    };
  });
  return { state, report, worktreeFiles, baseToHeadFiles };
}
/**
 * Computes the deterministic `git write-tree` SHA and diff state for a worktree against
 * `opts.baseCommitRef` (defaulting to `HEAD`) using a temporary `GIT_INDEX_FILE`.
 * Never mutates the worktree's real index or `HEAD`, never throws on zero-diff, and reports
 * out-of-scope / `runtime.dockerfile` / symlink violations structurally in `disallowedFiles`.
 */
export async function computeWorktreeTreeState(
  wtDir: string,
  opts: WorktreeTreeStateOptions,
): Promise<WorktreeTreeState> {
  const root = await assertValidWorktreeRoot(wtDir);
  return (await computeWorktreeTreeStateInternal(root, opts)).state;
}
export async function validateAndDiffWorktree(
  wtDir: string,
  editable: readonly string[],
  opts?: WorktreeValidateOptions,
) {
  const root = await assertValidWorktreeRoot(wtDir);
  const { state, report } = await computeWorktreeTreeStateInternal(root, {
    editablePaths: editable,
    ...(opts?.manifest ? { manifest: opts.manifest } : {}),
  });
  if (!state.ok) throwPathViolations(report, editable);
  return { changedFiles: state.changedFiles, patch: state.patch };
}
export type SnapshotWorktreeOptions = R<
  WorktreeValidateOptions & {
    editablePaths: readonly string[];
    baseCommitRef?: string;
    message?: string;
    author?: R<{ name: string; email: string }>;
  }
>;
export type SnapshotWorktreeResult = R<{
  commitRef: string;
  treeHash: string;
  refName: string;
  changedFiles: string[];
  patch: string;
  dirty: boolean;
}>;
/**
 * Creates a temporary commit snapshot of a dirty (or clean) trial worktree under `refName`
 * without mutating `HEAD` or the worktree's index. Enforces `editable_paths` and immutable
 * `runtime.dockerfile` and returns the exact `git write-tree` SHA (`treeHash`).
 */
export async function snapshotWorktreeToRef(
  wtDir: string,
  refName: string,
  opts: SnapshotWorktreeOptions,
): Promise<SnapshotWorktreeResult> {
  checkRefName(refName, "snapshot ref name");
  const root = await assertValidWorktreeRoot(wtDir);
  const { state, report } = await computeWorktreeTreeStateInternal(root, opts);
  if (!state.ok) throwPathViolations(report, opts.editablePaths);
  let commitRef: string;
  if (state.hasUncommittedChanges) {
    commitRef = await commitTreeToRef(
      root,
      state.treeHash,
      state.baseCommitRef,
      opts.message ?? "wip preview snapshot",
      { refName, author: opts.author },
    );
  } else {
    await git(["update-ref", refName, state.headSha], root);
    commitRef = state.headSha;
  }
  return {
    commitRef,
    treeHash: state.treeHash,
    refName,
    changedFiles: state.changedFiles,
    patch: state.patch,
    dirty: state.dirty,
  };
}
export type CheckpointWorktreeOptions = SnapshotWorktreeOptions;
export type CheckpointWorktreeResult = R<{
  commitRef: string;
  treeHash: string;
  refName: string;
  baseCommitRef: string;
  changedFiles: string[];
  patch: string;
  noop: boolean;
}>;
/**
 * Checkpoints allowed worktree changes onto `refName` (`refs/thermite/runs/<runId>/draft/<laneId>`)
 * without mutating `HEAD` or the worktree's index, and without throwing on zero-diff (`noop: true`).
 */
export async function checkpointWorktreeToRef(
  wtDir: string,
  refName: string,
  opts: CheckpointWorktreeOptions,
): Promise<CheckpointWorktreeResult> {
  checkRefName(refName, "checkpoint ref name");
  const root = await assertValidWorktreeRoot(wtDir);
  const { state, report } = await computeWorktreeTreeStateInternal(root, opts);
  if (!state.ok) throwPathViolations(report, opts.editablePaths);
  const existingRefSha = (
    await git(["rev-parse", "--verify", `${refName}^{commit}`], root).catch(() => "")
  ).trim();
  const existingRefTree = existingRefSha
    ? (
        await git(["rev-parse", "--verify", `${existingRefSha}^{tree}`], root).catch(() => "")
      ).trim()
    : "";
  const common = {
    treeHash: state.treeHash,
    refName,
    baseCommitRef: state.baseCommitRef,
  };
  if (!state.changedFiles.length) {
    if (existingRefSha && existingRefTree !== state.treeHash) {
      await git(["update-ref", refName, state.baseCommitRef], root);
    }
    const commitRef =
      existingRefSha && existingRefTree === state.treeHash ? existingRefSha : state.baseCommitRef;
    return { ...common, commitRef, changedFiles: [], patch: "", noop: true };
  }
  if (existingRefSha && existingRefTree === state.treeHash) {
    const existingParent = (
      await git(["rev-parse", "--verify", `${existingRefSha}^1`], root).catch(() => "")
    ).trim();
    if (existingParent === state.baseCommitRef) {
      return {
        ...common,
        commitRef: existingRefSha,
        changedFiles: state.changedFiles,
        patch: state.patch,
        noop: true,
      };
    }
  }
  const commitRef = await commitTreeToRef(
    root,
    state.treeHash,
    state.baseCommitRef,
    opts.message ?? "wip checkpoint",
    { refName, author: opts.author },
  );
  return {
    ...common,
    commitRef,
    changedFiles: state.changedFiles,
    patch: state.patch,
    noop: false,
  };
}
export type ShelveWorktreeOptions = R<SnapshotWorktreeOptions & { strictEditablePaths?: boolean }>;
export type ShelveWorktreeResult = R<{
  shelved: boolean;
  commitRef: string;
  treeHash: string;
  refName: string;
  baseCommitRef: string;
  changedFiles: string[];
  skippedDisallowedFiles: string[];
}>;
/**
 * Captures current dirty or WIP worktree edits onto `shelveRefName`
 * (`refs/thermite/runs/<runId>/shelved/<laneId>/<seq>`) if they differ from `baseCommitRef`.
 * Never stages disallowed paths, `runtime.dockerfile`, or escaping symlinks.
 */
export async function shelveWorktreeToRef(
  wtDir: string,
  shelveRefName: string,
  opts: ShelveWorktreeOptions,
): Promise<ShelveWorktreeResult> {
  checkRefName(shelveRefName, "shelve ref name");
  const root = await assertValidWorktreeRoot(wtDir);
  const { state, report, worktreeFiles, baseToHeadFiles } = await computeWorktreeTreeStateInternal(
    root,
    { ...opts, includePatch: false },
  );
  let treeHash = state.treeHash;
  let changedFiles = state.changedFiles;
  let skippedDisallowedFiles: string[] = [];
  if (!state.ok) {
    if (opts.strictEditablePaths) throwPathViolations(report, opts.editablePaths);
    skippedDisallowedFiles = report.disallowedFiles;
    const disallowed = new Set(report.disallowedFiles);
    const allowedWtFiles = worktreeFiles.filter((f) => !disallowed.has(f));
    const baseTree = baseToHeadFiles.some((f) => disallowed.has(f))
      ? state.baseCommitRef
      : state.headSha;
    const filtered = await withTempIndex("thermite-shelve-idx", async (env) => {
      await git(["read-tree", baseTree], root, env);
      if (allowedWtFiles.length > 0) await git(["add", "-A", "--", ...allowedWtFiles], root, env);
      const t = (await git(["write-tree"], root, env)).trim();
      const c = parseNulPathList(
        await git(["diff", "--cached", "--name-only", "-z", state.baseCommitRef], root, env),
      );
      return { treeHash: t, changedFiles: c };
    });
    treeHash = filtered.treeHash;
    changedFiles = filtered.changedFiles;
  }
  if (!changedFiles.length) {
    return {
      shelved: false,
      commitRef: state.baseCommitRef,
      treeHash,
      refName: shelveRefName,
      baseCommitRef: state.baseCommitRef,
      changedFiles: [],
      skippedDisallowedFiles,
    };
  }
  const commitRef = await commitTreeToRef(
    root,
    treeHash,
    state.baseCommitRef,
    opts.message ?? "shelved wip",
    { refName: shelveRefName, author: opts.author },
  );
  return {
    shelved: true,
    commitRef,
    treeHash,
    refName: shelveRefName,
    baseCommitRef: state.baseCommitRef,
    changedFiles,
    skippedDisallowedFiles,
  };
}
export type ResetWorktreeResult = R<{ commitRef: string; treeHash: string }>;
/**
 * Cleanly resets a trial worktree's detached `HEAD`, index, and working directory to `targetCommitRef`
 * (`git checkout --detach --force` + `git reset --hard` + `git clean -fd`).
 */
export async function resetWorktreeToCommit(
  wtDir: string,
  targetCommitRef: string,
): Promise<ResetWorktreeResult> {
  const root = await assertValidWorktreeRoot(wtDir);
  const commitRef = await resolveCommit(root, targetCommitRef, "targetCommitRef");
  await git(["checkout", "--detach", "--force", commitRef], root);
  await git(["reset", "--hard", commitRef], root);
  await git(["clean", "-fd"], root);
  const treeHash = (await git(["rev-parse", "HEAD^{tree}"], root)).trim();
  return { commitRef, treeHash };
}
function parseMergeTreeZOutput(stdout: string, hasConflicts: boolean) {
  const parts = stdout.split("\0");
  const treeHash = (parts[0] ?? "").trim();
  if (!/^[0-9a-f]{40,64}$/i.test(treeHash)) {
    throw new ThermiteError(
      "INTERNAL",
      `Unexpected git merge-tree output: ${scrubGitOutput(stdout.slice(0, 200))}`,
    );
  }
  if (!hasConflicts)
    return { treeHash, conflictedFiles: [] as string[], conflictMessages: [] as string[] };
  const conflictedFiles: string[] = [];
  let idx = 1;
  while (idx < parts.length && parts[idx] !== "") {
    const filePath = parts[idx];
    if (filePath) conflictedFiles.push(filePath);
    idx += 1;
  }
  if (idx < parts.length && parts[idx] === "") idx += 1;
  const conflictMessages: string[] = [];
  while (idx < parts.length) {
    const countRaw = parts[idx];
    if (!countRaw) {
      idx += 1;
      continue;
    }
    const pathCount = Number.parseInt(countRaw, 10);
    if (!Number.isFinite(pathCount) || pathCount < 0) {
      conflictMessages.push(countRaw.trim());
      idx += 1;
      continue;
    }
    const typeIdx = idx + 1 + pathCount;
    const msg = (parts[typeIdx + 1] ?? parts[typeIdx] ?? "").trim();
    if (msg) conflictMessages.push(msg);
    idx = typeIdx + 2;
  }
  return { treeHash, conflictedFiles: [...new Set(conflictedFiles)].sort(), conflictMessages };
}
function extractConflictHunks(content: string, maxHunks = 4, maxBytes = 1536): string {
  const lines = content.split(/\r?\n/);
  const hunks: string[] = [];
  for (let i = 0; i < lines.length && hunks.length < maxHunks; ) {
    if (!(lines[i] ?? "").startsWith("<<<<<<<")) {
      i += 1;
      continue;
    }
    let end = i;
    while (end < lines.length && !(lines[end] ?? "").startsWith(">>>>>>>")) end += 1;
    hunks.push(lines.slice(Math.max(0, i - 1), Math.min(lines.length, end + 2)).join("\n"));
    i = Math.max(end + 1, i + 1);
  }
  const joined = hunks.join("\n...\n");
  if (!joined || Buffer.byteLength(joined, "utf8") <= maxBytes) return joined;
  return `${joined.slice(0, Math.max(128, maxBytes - 24))}\n... [hunk truncated]`;
}
async function buildBoundedConflictSummary(
  root: string,
  conflictedFiles: readonly string[],
  conflictMessages: readonly string[],
  maxBytes = 4096,
): Promise<string> {
  const conflictOnly = conflictMessages.filter((m) => /\bCONFLICT\b/i.test(m));
  const lines = [
    ...(conflictOnly.length
      ? conflictOnly
      : conflictMessages.length
        ? conflictMessages
        : [`Merge conflict in: ${conflictedFiles.join(", ")}`]),
  ];
  for (const rel of conflictedFiles) {
    const abs = path.resolve(root, rel);
    if (!isInsideRoot(root, abs)) continue;
    const raw = await fs.readFile(abs, "utf8").catch(() => "");
    if (!raw || raw.includes("\0")) continue;
    const hunks = extractConflictHunks(raw.slice(0, 65_536));
    if (hunks) lines.push(`--- ${rel} ---\n${hunks}`);
  }
  const summary = lines.join("\n").trim();
  if (Buffer.byteLength(summary, "utf8") <= maxBytes) return summary;
  return `${summary.slice(0, Math.max(128, maxBytes - 48))}\n... [conflict summary truncated]`;
}
export type RebaseWorktreeOptions = R<
  WorktreeValidateOptions & {
    baseCommitRef: string;
    frontierCommitRef: string;
    editablePaths: readonly string[];
    draftRefName?: string;
    wipCommitRef?: string;
    message?: string;
    author?: R<{ name: string; email: string }>;
    maxConflictSummaryBytes?: number;
  }
>;
export type RebaseWorktreeCleanResult = R<{
  kind: "clean";
  commitRef: string;
  treeHash: string;
  baseCommitRef: string;
  changedFiles: string[];
  patch: string;
  refName?: string;
  alreadyUpToDate?: boolean;
}>;
export type RebaseWorktreeConflictResult = R<{
  kind: "conflict";
  baseCommitRef: string;
  conflictedFiles: string[];
  conflictSummary: string;
  conflictMessages: string[];
}>;
export type RebaseWorktreeResult = RebaseWorktreeCleanResult | RebaseWorktreeConflictResult;
/**
 * Performs a 3-way merge-tree rebase of the worktree's changes (`baseCommitRef..HEAD/wip`)
 * onto `frontierCommitRef` using `git merge-tree --write-tree --merge-base`.
 * - Clean: creates a rebased commit with parent `frontierCommitRef`, updates `draftRefName`
 *   (if provided), and materializes the rebased commit into `wtDir`.
 * - Conflict: resets `HEAD` to `frontierCommitRef`, materializes conflict markers into `wtDir`
 *   without touching `draftRefName`, and returns bounded conflict hunks for in-turn resolution.
 */
export async function rebaseWorktreeOntoCommit(
  wtDir: string,
  opts: RebaseWorktreeOptions,
): Promise<RebaseWorktreeResult> {
  const root = await assertValidWorktreeRoot(wtDir);
  const baseSha = await resolveCommit(root, opts.baseCommitRef, "baseCommitRef");
  const frontierSha = await resolveCommit(root, opts.frontierCommitRef, "frontierCommitRef");
  const draftRefName = opts.draftRefName
    ? checkRefName(opts.draftRefName, "draftRefName")
    : undefined;
  const refOpt = draftRefName ? { refName: draftRefName } : {};
  const frontierTreeHash = (
    await git(["rev-parse", "--verify", `${frontierSha}^{tree}`], root)
  ).trim();
  const finishCleanFrontier = async (
    alreadyUpToDate?: boolean,
  ): Promise<RebaseWorktreeCleanResult> => {
    await resetWorktreeToCommit(root, frontierSha);
    if (draftRefName) await git(["update-ref", draftRefName, frontierSha], root);
    return {
      kind: "clean",
      commitRef: frontierSha,
      treeHash: frontierTreeHash,
      baseCommitRef: frontierSha,
      changedFiles: [],
      patch: "",
      ...refOpt,
      ...(alreadyUpToDate ? { alreadyUpToDate: true } : {}),
    };
  };

  let wipCommit: string;
  if (opts.wipCommitRef) {
    wipCommit = await resolveCommit(root, opts.wipCommitRef, "wipCommitRef");
    const wipFiles = parseNulPathList(
      await git(["diff", "--name-only", "-z", baseSha, wipCommit], root),
    );
    const wipReport = await checkWorktreePathViolations(root, wipFiles, opts.editablePaths, opts);
    if (wipReport.disallowedFiles.length > 0) throwPathViolations(wipReport, opts.editablePaths);
    if (!wipFiles.length) return finishCleanFrontier(baseSha === frontierSha);
  } else {
    const { state, report } = await computeWorktreeTreeStateInternal(root, {
      editablePaths: opts.editablePaths,
      baseCommitRef: baseSha,
      ...(opts.manifest ? { manifest: opts.manifest } : {}),
      includePatch: false,
    });
    if (!state.ok) throwPathViolations(report, opts.editablePaths);
    if (!state.changedFiles.length) return finishCleanFrontier(baseSha === frontierSha);
    if (baseSha === frontierSha) {
      const commitRef = await commitTreeToRef(
        root,
        state.treeHash,
        frontierSha,
        opts.message ?? "wip on frontier",
        { ...refOpt, author: opts.author },
      );
      await resetWorktreeToCommit(root, commitRef);
      const patch = await git(
        ["diff", "--no-ext-diff", "--no-textconv", "--binary", frontierSha, commitRef],
        root,
      );
      return {
        kind: "clean",
        commitRef,
        treeHash: state.treeHash,
        baseCommitRef: frontierSha,
        changedFiles: state.changedFiles,
        patch,
        ...refOpt,
        alreadyUpToDate: true,
      };
    }
    wipCommit = await commitTreeToRef(root, state.treeHash, baseSha, "wip pre-rebase", {
      author: opts.author,
    });
  }

  const mergeRes = await gitRaw(
    [
      "merge-tree",
      "--write-tree",
      "--name-only",
      "-z",
      "--messages",
      `--merge-base=${baseSha}`,
      frontierSha,
      wipCommit,
    ],
    root,
  );
  if (mergeRes.code !== 0 && mergeRes.code !== 1) {
    throw new ThermiteError(
      "INTERNAL",
      `git merge-tree failed: ${scrubGitOutput(mergeRes.stderr.trim() || mergeRes.stdout.trim() || `exit ${mergeRes.code}`)}`,
    );
  }
  const parsed = parseMergeTreeZOutput(mergeRes.stdout, mergeRes.code === 1);

  if (mergeRes.code === 0) {
    const changedFiles = await diffTreePaths(root, `${frontierSha}^{tree}`, parsed.treeHash);
    if (!changedFiles.length) return finishCleanFrontier();
    const rtArg = toRuntimeBlockArg(opts.manifest);
    const mergedBad = changedFiles.filter(
      (rel) => !matchesEditablePaths(rel, opts.editablePaths) || isPathBlockedByRuntime(rel, rtArg),
    );
    if (mergedBad.length) {
      throw valE(`Rebased tree touches disallowed path(s): ${mergedBad.join(", ")}`, {
        violations: mergedBad,
        editablePaths: [...opts.editablePaths],
      });
    }
    const commitRef = await commitTreeToRef(
      root,
      parsed.treeHash,
      frontierSha,
      opts.message ?? "rebased wip onto frontier",
      { ...refOpt, author: opts.author },
    );
    await resetWorktreeToCommit(root, commitRef);
    const patch = await git(
      ["diff", "--no-ext-diff", "--no-textconv", "--binary", frontierSha, commitRef],
      root,
    );
    return {
      kind: "clean",
      commitRef,
      treeHash: parsed.treeHash,
      baseCommitRef: frontierSha,
      changedFiles,
      patch,
      ...refOpt,
    };
  }

  await resetWorktreeToCommit(root, frontierSha);
  for (const rel of await diffTreePaths(root, `${frontierSha}^{tree}`, parsed.treeHash, "D")) {
    const abs = path.resolve(root, rel);
    if (isInsideRoot(root, abs)) await fs.rm(abs, { force: true });
  }
  const upsertFiles = await diffTreePaths(root, `${frontierSha}^{tree}`, parsed.treeHash, "AMCT");
  if (upsertFiles.length > 0) {
    await withTempIndex("thermite-conflict-idx", async (env) => {
      await git(["read-tree", parsed.treeHash], root, env);
      await git(["checkout-index", "-f", "--", ...upsertFiles], root, env);
    });
  }
  const conflictSummary = await buildBoundedConflictSummary(
    root,
    parsed.conflictedFiles,
    parsed.conflictMessages,
    opts.maxConflictSummaryBytes ?? 4096,
  );
  return {
    kind: "conflict",
    baseCommitRef: frontierSha,
    conflictedFiles: parsed.conflictedFiles,
    conflictSummary,
    conflictMessages: parsed.conflictMessages,
  };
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
  await git(["commit", "-m", opts.message], root, buildCommitEnv(opts.author));
  const commitRef = (await git(["rev-parse", "HEAD"], root)).trim();
  const treeHash = (await git(["rev-parse", "HEAD^{tree}"], root)).trim();
  return { commitRef, treeHash, ...diff };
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

  const readRefCommit = async (repoId: string, refName: string) => {
    checkRefName(refName, "refName");
    let mirrorDir: string;
    try {
      mirrorDir = await resolveExistingMirrorDir(repoId);
    } catch {
      return null;
    }
    const commitRef = (
      await gDir(mirrorDir, "rev-parse", "--verify", `${refName}^{commit}`).catch(() => "")
    ).trim();
    if (!commitRef) return null;
    const treeHash = (
      await gDir(mirrorDir, "rev-parse", "--verify", `${commitRef}^{tree}`).catch(() => "")
    ).trim();
    return treeHash ? { refName, commitRef, treeHash } : null;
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
    async pinWipDraftRef(repoId: string, runId: string, laneId: string, commitRef: string) {
      checkCommitish(commitRef, "commitRef");
      const mirrorDir = await resolveExistingMirrorDir(repoId);
      const refName = runWipDraftRefName(runId, laneId);
      await gDir(mirrorDir, "update-ref", refName, commitRef);
      return refName;
    },
    readRefCommit,
    readWipDraftRef(repoId: string, runId: string, laneId: string) {
      return readRefCommit(repoId, runWipDraftRefName(runId, laneId));
    },
    async clearWipDraftRef(repoId: string, runId: string, laneId: string) {
      const mirrorDir = await resolveExistingMirrorDir(repoId);
      const refName = runWipDraftRefName(runId, laneId);
      if (!(await gDir(mirrorDir, "rev-parse", "--verify", refName).catch(() => "")).trim()) {
        return false;
      }
      await gDir(mirrorDir, "update-ref", "-d", refName);
      return true;
    },
    async pinShelvedWipRef(
      repoId: string,
      runId: string,
      laneId: string,
      seq: number | string,
      commitRef: string,
    ) {
      checkCommitish(commitRef, "commitRef");
      const mirrorDir = await resolveExistingMirrorDir(repoId);
      const refName = runShelvedWipRefName(runId, laneId, seq);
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
