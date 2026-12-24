import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { ThermiteError } from "@thermite/core/errors";
import {
  checkpointWorktreeToRef,
  commitTrialChanges,
  computeWorktreeTreeState,
  createWorktreeManager,
  isUnsupportedMergeBaseOptionError,
  rebaseWorktreeOntoCommit,
  resetWorktreeToCommit,
  runAttemptRefName,
  runFrontierRefName,
  runShelvedWipRefName,
  runWipDraftRefName,
  runWipPreviewRefName,
  shelveWorktreeToRef,
  snapshotWorktreeToRef,
} from "../src/walls/worktree.ts";

const execFileP = promisify(execFile);

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Thermite Test",
  GIT_AUTHOR_EMAIL: "test@thermite.local",
  GIT_COMMITTER_NAME: "Thermite Test",
  GIT_COMMITTER_EMAIL: "test@thermite.local",
  GIT_TERMINAL_PROMPT: "0",
};

async function runGit(args: readonly string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileP("git", [...args], {
    cwd,
    env: { ...process.env, ...GIT_ENV },
  });
  return stdout.trim();
}

async function initRepoWithFiles(
  baseDir: string,
  files: Record<string, string>,
): Promise<{
  srcRepo: string;
  initialCommit: string;
  mgr: ReturnType<typeof createWorktreeManager>;
  mirrorDir: string;
}> {
  const srcRepo = path.join(baseDir, "origin-repo");
  const mirrorsDir = path.join(baseDir, "mirrors");
  const worktreesDir = path.join(baseDir, "worktrees");
  await fs.mkdir(srcRepo, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(srcRepo, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, "utf8");
  }
  await runGit(["init", "-b", "main"], srcRepo);
  await runGit(["add", "-A"], srcRepo);
  await runGit(["commit", "-m", "initial"], srcRepo);
  const initialCommit = await runGit(["rev-parse", "HEAD"], srcRepo);
  const mgr = createWorktreeManager({ mirrorsDir, worktreesDir });
  const { mirrorDir } = await mgr.ensureBareMirror("demo-repo", srcRepo);
  return { srcRepo, initialCommit, mgr, mirrorDir };
}

test("disjoint ref helpers coexist without Git D/F collisions and cleanupRunRefs cleans draft, shelved, and wip refs", async () => {
  const runId = "run_wvs_01";
  const laneId = "lane-1";

  const draftRef = runWipDraftRefName(runId, laneId);
  const previewRef1 = runWipPreviewRefName(runId, laneId, 1);
  const previewRef2 = runWipPreviewRefName(runId, laneId, 2);
  const shelvedRef1 = runShelvedWipRefName(runId, laneId, 1);
  const shelvedRef2 = runShelvedWipRefName(runId, laneId, 2);
  const frontierRef = runFrontierRefName(runId, laneId);
  const keepAttemptRef = runAttemptRefName(runId, "att-keep");
  const dropAttemptRef = runAttemptRefName(runId, "att-drop");

  assert.equal(draftRef, `refs/thermite/runs/${runId}/draft/${laneId}`);
  assert.equal(previewRef1, `refs/thermite/runs/${runId}/wip/${laneId}/1`);
  assert.equal(shelvedRef1, `refs/thermite/runs/${runId}/shelved/${laneId}/1`);

  // Invalid segments fail closed with VALIDATION_ERROR
  assert.throws(
    () => runWipDraftRefName("../bad", laneId),
    (err: unknown) => err instanceof ThermiteError && err.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () => runShelvedWipRefName(runId, "lane/slash", 1),
    (err: unknown) => err instanceof ThermiteError && err.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () => runShelvedWipRefName(runId, laneId, "1.lock"),
    (err: unknown) => err instanceof ThermiteError && err.code === "VALIDATION_ERROR",
  );

  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-refs-"));
  try {
    const { initialCommit, mgr, mirrorDir } = await initRepoWithFiles(base, {
      "src/app.ts": "export const v = 1;\n",
    });

    // Create draft/*, wip/*/*, shelved/*/*, frontier/*, and attempts/* simultaneously in one real bare repo
    for (const ref of [
      draftRef,
      previewRef1,
      previewRef2,
      shelvedRef1,
      shelvedRef2,
      frontierRef,
      keepAttemptRef,
      dropAttemptRef,
    ]) {
      await runGit(["--git-dir", mirrorDir, "update-ref", ref, initialCommit]);
    }

    // All refs coexist and resolve cleanly (zero Git D/F lock collision)
    for (const ref of [
      draftRef,
      previewRef1,
      previewRef2,
      shelvedRef1,
      shelvedRef2,
      frontierRef,
      keepAttemptRef,
      dropAttemptRef,
    ]) {
      const resolved = await runGit(["--git-dir", mirrorDir, "rev-parse", "--verify", ref]);
      assert.equal(resolved, initialCommit);
    }

    // cleanupRunRefs removes draft/*, shelved/*, wip/*, frontier/*, and unpreserved attempts/*
    const deleted = await mgr.cleanupRunRefs("demo-repo", runId, {
      preserveAttemptIds: ["att-keep"],
    });
    assert.equal(deleted, 7);

    const remainingRaw = await runGit([
      "--git-dir",
      mirrorDir,
      "for-each-ref",
      "--format=%(refname)",
      `refs/thermite/runs/${runId}/`,
    ]);
    const remaining = remainingRaw ? remainingRaw.split(/\r?\n/).filter(Boolean) : [];
    assert.deepEqual(remaining, [keepAttemptRef]);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("computeWorktreeTreeState handles zero-diff cleanly, matches snapshotWorktreeToRef treeHash without mutating index/HEAD, and reports disallowed files", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-treestate-"));
  const outsideFile = path.join(base, "outside-secret.txt");
  await fs.writeFile(outsideFile, "SECRET_DATA\n", "utf8");

  try {
    const { initialCommit, mgr } = await initRepoWithFiles(base, {
      "src/app.ts": "export const v = 1;\n",
      "docs/guide.md": "# Guide\n",
      Dockerfile: "FROM node:22\n",
    });

    const wt = await mgr.createTrialWorktree({
      repoId: "demo-repo",
      trialId: "trial-tree-1",
      ref: initialCommit,
    });
    try {
      const headTree = await runGit(["rev-parse", "HEAD^{tree}"], wt.worktreeDir);
      const gitDirRaw = (await fs.readFile(path.join(wt.worktreeDir, ".git"), "utf8"))
        .trim()
        .replace(/^gitdir:\s*/, "");
      const indexPath = path.join(gitDirRaw, "index");
      const indexBefore = await fs.readFile(indexPath);

      // 1. Zero-diff returns cleanly (dirty: false, stable treeHash, no throw)
      const cleanState = await computeWorktreeTreeState(wt.worktreeDir, {
        editablePaths: ["src/**"],
      });
      assert.equal(cleanState.ok, true);
      assert.equal(cleanState.dirty, false);
      assert.equal(cleanState.hasUncommittedChanges, false);
      assert.equal(cleanState.headSha, initialCommit);
      assert.equal(cleanState.baseCommitRef, initialCommit);
      assert.equal(cleanState.treeHash, headTree);
      assert.deepEqual(cleanState.changedFiles, []);
      assert.deepEqual(cleanState.disallowedFiles, []);
      assert.equal(cleanState.patch, "");

      // Clean snapshotWorktreeToRef also returns exact treeHash
      const cleanSnap = await snapshotWorktreeToRef(
        wt.worktreeDir,
        runWipPreviewRefName("run_ts", "lane-1", 1),
        { editablePaths: ["src/**"] },
      );
      assert.equal(cleanSnap.dirty, false);
      assert.equal(cleanSnap.treeHash, headTree);

      // 2. Editable change + untracked file -> deterministic treeHash matching snapshotWorktreeToRef
      await fs.writeFile(
        path.join(wt.worktreeDir, "src", "app.ts"),
        "export const v = 2;\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(wt.worktreeDir, "src", "extra.ts"),
        "export const x = 42;\n",
        "utf8",
      );

      const dirtyState1 = await computeWorktreeTreeState(wt.worktreeDir, {
        editablePaths: ["src/**"],
      });
      const dirtyState2 = await computeWorktreeTreeState(wt.worktreeDir, {
        editablePaths: ["src/**"],
      });
      assert.equal(dirtyState1.ok, true);
      assert.equal(dirtyState1.dirty, true);
      assert.equal(dirtyState1.hasUncommittedChanges, true);
      assert.equal(dirtyState1.treeHash, dirtyState2.treeHash);
      assert.notEqual(dirtyState1.treeHash, headTree);
      assert.deepEqual(dirtyState1.changedFiles, ["src/app.ts", "src/extra.ts"]);
      assert.deepEqual(dirtyState1.disallowedFiles, []);
      assert.match(dirtyState1.patch, /export const v = 2/);
      assert.match(dirtyState1.patch, /export const x = 42/);

      const snap = await snapshotWorktreeToRef(
        wt.worktreeDir,
        runWipPreviewRefName("run_ts", "lane-1", 2),
        { editablePaths: ["src/**"] },
      );
      assert.equal(snap.dirty, true);
      assert.equal(snap.treeHash, dirtyState1.treeHash);
      assert.deepEqual(snap.changedFiles, ["src/app.ts", "src/extra.ts"]);

      // Neither computeWorktreeTreeState nor snapshotWorktreeToRef mutated real HEAD or index!
      assert.equal(await runGit(["rev-parse", "HEAD"], wt.worktreeDir), initialCommit);
      const indexAfter = await fs.readFile(indexPath);
      assert.deepEqual(indexAfter, indexBefore);

      // 3. Out-of-scope file reported in disallowedFiles without throwing
      await fs.writeFile(path.join(wt.worktreeDir, "docs", "guide.md"), "# Hacked\n", "utf8");
      const outOfScope = await computeWorktreeTreeState(wt.worktreeDir, {
        editablePaths: ["src/**"],
      });
      assert.equal(outOfScope.ok, false);
      assert.deepEqual(outOfScope.disallowedFiles, ["docs/guide.md"]);
      assert.deepEqual(outOfScope.runtimeBlocked, []);
      await fs.writeFile(path.join(wt.worktreeDir, "docs", "guide.md"), "# Guide\n", "utf8");

      // 4. runtime.dockerfile edit reported in disallowedFiles + runtimeBlocked even under ["**"]
      await fs.writeFile(path.join(wt.worktreeDir, "Dockerfile"), "FROM evil:latest\n", "utf8");
      const rtBlocked = await computeWorktreeTreeState(wt.worktreeDir, {
        editablePaths: ["**"],
        manifest: {
          runtime: {
            dockerfile: "Dockerfile",
            tmpfsMb: 64,
            tmpfsExec: false,
            maxProcs: 64,
            prepareTimeoutMs: 60_000,
          },
        },
      });
      assert.equal(rtBlocked.ok, false);
      assert.deepEqual(rtBlocked.disallowedFiles, ["Dockerfile"]);
      assert.deepEqual(rtBlocked.runtimeBlocked, ["Dockerfile"]);
      await fs.writeFile(path.join(wt.worktreeDir, "Dockerfile"), "FROM node:22\n", "utf8");

      // 5. Escaping symlink reported in disallowedFiles + symlinkViolations without throwing
      await fs.symlink(outsideFile, path.join(wt.worktreeDir, "src", "leak.ts"));
      const symBad = await computeWorktreeTreeState(wt.worktreeDir, {
        editablePaths: ["**"],
      });
      assert.equal(symBad.ok, false);
      assert.ok(symBad.disallowedFiles.includes("src/leak.ts"));
      assert.deepEqual(symBad.symlinkViolations, ["src/leak.ts"]);
      await fs.rm(path.join(wt.worktreeDir, "src", "leak.ts"), { force: true });
    } finally {
      await wt.destroy();
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("checkpointWorktreeToRef, shelveWorktreeToRef, resetWorktreeToCommit, and bare-mirror draft pin/read/clear support multi-turn resume", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-wip-"));
  const runId = "run_wip_01";
  const laneId = "lane-1";
  const draftRef = runWipDraftRefName(runId, laneId);
  const shelveRef = runShelvedWipRefName(runId, laneId, 1);

  try {
    const { initialCommit, mgr, mirrorDir } = await initRepoWithFiles(base, {
      "src/app.ts": "export const v = 1;\n",
      "src/util.ts": "export const u = 1;\n",
    });

    const wt1 = await mgr.createTrialWorktree({
      repoId: "demo-repo",
      trialId: "trial-turn-1",
      ref: initialCommit,
    });
    let cp1CommitRef = "";
    let cp1TreeHash = "";
    try {
      // 1. Clean worktree -> checkpointWorktreeToRef returns noop: true without throwing
      const noopCp = await checkpointWorktreeToRef(wt1.worktreeDir, draftRef, {
        editablePaths: ["src/**"],
        baseCommitRef: initialCommit,
        message: "empty checkpoint",
      });
      assert.equal(noopCp.noop, true);
      assert.equal(noopCp.commitRef, initialCommit);
      assert.deepEqual(noopCp.changedFiles, []);

      // 2. Dirty edit -> checkpointWorktreeToRef commits onto draftRef without mutating HEAD
      await fs.writeFile(
        path.join(wt1.worktreeDir, "src", "app.ts"),
        "export const v = 2;\n",
        "utf8",
      );
      const cp1 = await checkpointWorktreeToRef(wt1.worktreeDir, draftRef, {
        editablePaths: ["src/**"],
        baseCommitRef: initialCommit,
        message: "turn 1 wip",
      });
      assert.equal(cp1.noop, false);
      assert.notEqual(cp1.commitRef, initialCommit);
      assert.deepEqual(cp1.changedFiles, ["src/app.ts"]);
      assert.equal(cp1.refName, draftRef);
      assert.equal(await runGit(["rev-parse", "HEAD"], wt1.worktreeDir), initialCommit);
      cp1CommitRef = cp1.commitRef;
      cp1TreeHash = cp1.treeHash;

      // Repeating checkpointWorktreeToRef with identical state is a clean noop
      const cp1Repeat = await checkpointWorktreeToRef(wt1.worktreeDir, draftRef, {
        editablePaths: ["src/**"],
        baseCommitRef: initialCommit,
        message: "turn 1 repeat",
      });
      assert.equal(cp1Repeat.noop, true);
      assert.equal(cp1Repeat.commitRef, cp1.commitRef);
      assert.equal(cp1Repeat.treeHash, cp1.treeHash);

      // Bare-mirror readWipDraftRef sees the checkpointed draft immediately
      const readDraft = await mgr.readWipDraftRef("demo-repo", runId, laneId);
      assert.ok(readDraft);
      assert.equal(readDraft.refName, draftRef);
      assert.equal(readDraft.commitRef, cp1.commitRef);
      assert.equal(readDraft.treeHash, cp1.treeHash);
    } finally {
      await wt1.destroy();
    }

    // 3. Resume Turn 2 from bare-mirror draft commit in a brand new worktree
    const resumedDraft = await mgr.readWipDraftRef("demo-repo", runId, laneId);
    assert.ok(resumedDraft);
    const wt2 = await mgr.createTrialWorktree({
      repoId: "demo-repo",
      trialId: "trial-turn-2",
      ref: resumedDraft.commitRef,
    });
    try {
      // Turn 1 edit is materialized on disk; computeWorktreeTreeState against initialCommit sees it even with clean working tree!
      assert.equal(
        await fs.readFile(path.join(wt2.worktreeDir, "src", "app.ts"), "utf8"),
        "export const v = 2;\n",
      );
      const resumedState = await computeWorktreeTreeState(wt2.worktreeDir, {
        editablePaths: ["src/**"],
        baseCommitRef: initialCommit,
      });
      assert.equal(resumedState.ok, true);
      assert.equal(resumedState.dirty, true);
      assert.equal(resumedState.hasUncommittedChanges, false);
      assert.equal(resumedState.treeHash, cp1TreeHash);
      assert.deepEqual(resumedState.changedFiles, ["src/app.ts"]);

      // Make another edit + untracked file in Turn 2, then shelve and reset
      await fs.writeFile(
        path.join(wt2.worktreeDir, "src", "util.ts"),
        "export const u = 99;\n",
        "utf8",
      );
      await fs.mkdir(path.join(wt2.worktreeDir, "src", "scratch"), { recursive: true });
      await fs.writeFile(
        path.join(wt2.worktreeDir, "src", "scratch", "tmp.ts"),
        "export const tmp = true;\n",
        "utf8",
      );

      const shelved = await shelveWorktreeToRef(wt2.worktreeDir, shelveRef, {
        editablePaths: ["src/**"],
        baseCommitRef: initialCommit,
        message: "discarded dead-end",
      });
      assert.equal(shelved.shelved, true);
      assert.equal(shelved.refName, shelveRef);
      assert.deepEqual(shelved.changedFiles, ["src/app.ts", "src/scratch/tmp.ts", "src/util.ts"]);
      const shelvedResolved = await runGit([
        "--git-dir",
        mirrorDir,
        "rev-parse",
        "--verify",
        shelveRef,
      ]);
      assert.equal(shelvedResolved, shelved.commitRef);

      // Reset worktree cleanly back to initialCommit (removes edits AND untracked dirs)
      const resetRes = await resetWorktreeToCommit(wt2.worktreeDir, initialCommit);
      assert.equal(resetRes.commitRef, initialCommit);
      assert.equal(await runGit(["rev-parse", "HEAD"], wt2.worktreeDir), initialCommit);
      assert.equal(
        await fs.readFile(path.join(wt2.worktreeDir, "src", "app.ts"), "utf8"),
        "export const v = 1;\n",
      );
      assert.equal(
        await fs.access(path.join(wt2.worktreeDir, "src", "scratch")).then(
          () => true,
          () => false,
        ),
        false,
      );

      // Shelving an already-clean worktree returns shelved: false without creating a new ref
      const shelveClean = await shelveWorktreeToRef(
        wt2.worktreeDir,
        runShelvedWipRefName(runId, laneId, 2),
        {
          editablePaths: ["src/**"],
          baseCommitRef: initialCommit,
        },
      );
      assert.equal(shelveClean.shelved, false);
      assert.deepEqual(shelveClean.changedFiles, []);

      // pinWipDraftRef & clearWipDraftRef manage draft ref in bare mirror cleanly
      await mgr.pinWipDraftRef("demo-repo", runId, laneId, cp1CommitRef);
      assert.equal(
        (await mgr.readWipDraftRef("demo-repo", runId, laneId))?.commitRef,
        cp1CommitRef,
      );
      assert.equal(await mgr.clearWipDraftRef("demo-repo", runId, laneId), true);
      assert.equal(await mgr.readWipDraftRef("demo-repo", runId, laneId), null);
      assert.equal(await mgr.clearWipDraftRef("demo-repo", runId, laneId), false);
    } finally {
      await wt2.destroy();
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("rebaseWorktreeOntoCommit cleanly merges disjoint multi-lane changes [A] + [B] -> [A, B] and updates draft ref", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-rebase-clean-"));
  const runId = "run_rebase_clean";
  const draftRefA = runWipDraftRefName(runId, "lane-a");

  try {
    const { initialCommit, mgr } = await initRepoWithFiles(base, {
      "src/a.ts": "export const a = 0;\n",
      "src/b.ts": "export const b = 0;\n",
      "src/shared.ts": "line1\nline2\nline3\n",
    });

    // Lane B advances the frontier to [B]
    const wtB = await mgr.createTrialWorktree({
      repoId: "demo-repo",
      trialId: "trial-lane-b",
      ref: initialCommit,
    });
    let frontierCommitRef = "";
    try {
      await fs.writeFile(
        path.join(wtB.worktreeDir, "src", "b.ts"),
        "export const b = 2;\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(wtB.worktreeDir, "src", "b-extra.ts"),
        "export const bExtra = true;\n",
        "utf8",
      );
      const commitB = await commitTrialChanges(wtB.worktreeDir, {
        editablePaths: ["src/**"],
        message: "lane B goal",
      });
      frontierCommitRef = commitB.commitRef;
    } finally {
      await wtB.destroy();
    }

    // Lane A started at initialCommit and edits disjoint files [A]
    const wtA = await mgr.createTrialWorktree({
      repoId: "demo-repo",
      trialId: "trial-lane-a",
      ref: initialCommit,
    });
    try {
      await fs.writeFile(
        path.join(wtA.worktreeDir, "src", "a.ts"),
        "export const a = 1;\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(wtA.worktreeDir, "src", "a-extra.ts"),
        "export const aExtra = true;\n",
        "utf8",
      );

      const rebased = await rebaseWorktreeOntoCommit(wtA.worktreeDir, {
        baseCommitRef: initialCommit,
        frontierCommitRef,
        editablePaths: ["src/**"],
        draftRefName: draftRefA,
        message: "rebased lane A onto frontier",
      });

      assert.equal(rebased.kind, "clean");
      assert.equal(rebased.baseCommitRef, frontierCommitRef);
      assert.deepEqual(rebased.changedFiles, ["src/a-extra.ts", "src/a.ts"]);
      assert.equal(rebased.refName, draftRefA);

      // Rebased commit has parent = frontierCommitRef and is materialized as HEAD in wtA
      assert.equal(await runGit(["rev-parse", "HEAD"], wtA.worktreeDir), rebased.commitRef);
      assert.equal(await runGit(["rev-parse", "HEAD^1"], wtA.worktreeDir), frontierCommitRef);
      assert.equal(await runGit(["rev-parse", "HEAD^{tree}"], wtA.worktreeDir), rebased.treeHash);

      // Draft ref in bare mirror updated to the rebased commit
      const draft = await mgr.readWipDraftRef("demo-repo", runId, "lane-a");
      assert.ok(draft);
      assert.equal(draft.commitRef, rebased.commitRef);
      assert.equal(draft.treeHash, rebased.treeHash);

      // Working tree contains BOTH [A] and [B]
      assert.equal(
        await fs.readFile(path.join(wtA.worktreeDir, "src", "a.ts"), "utf8"),
        "export const a = 1;\n",
      );
      assert.equal(
        await fs.readFile(path.join(wtA.worktreeDir, "src", "a-extra.ts"), "utf8"),
        "export const aExtra = true;\n",
      );
      assert.equal(
        await fs.readFile(path.join(wtA.worktreeDir, "src", "b.ts"), "utf8"),
        "export const b = 2;\n",
      );
      assert.equal(
        await fs.readFile(path.join(wtA.worktreeDir, "src", "b-extra.ts"), "utf8"),
        "export const bExtra = true;\n",
      );

      // Subsequent computeWorktreeTreeState against frontierCommitRef matches rebased.treeHash
      const postState = await computeWorktreeTreeState(wtA.worktreeDir, {
        baseCommitRef: frontierCommitRef,
        editablePaths: ["src/**"],
      });
      assert.equal(postState.ok, true);
      assert.equal(postState.treeHash, rebased.treeHash);
      assert.deepEqual(postState.changedFiles, ["src/a-extra.ts", "src/a.ts"]);
    } finally {
      await wtA.destroy();
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("rebaseWorktreeOntoCommit detects same-line conflicts, materializes markers onto frontier HEAD, and allows in-turn resolution", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-rebase-conflict-"));
  const runId = "run_rebase_conflict";
  const draftRefA = runWipDraftRefName(runId, "lane-a");

  try {
    const { initialCommit, mgr } = await initRepoWithFiles(base, {
      "src/shared.ts":
        "export const header = 1;\nexport const value = 'base';\nexport const footer = 3;\n",
      "src/a.ts": "export const a = 0;\n",
    });

    // Lane B updates line 2 of src/shared.ts and advances frontier
    const wtB = await mgr.createTrialWorktree({
      repoId: "demo-repo",
      trialId: "trial-conflict-b",
      ref: initialCommit,
    });
    let frontierCommitRef = "";
    try {
      await fs.writeFile(
        path.join(wtB.worktreeDir, "src", "shared.ts"),
        "export const header = 1;\nexport const value = 'lane-b-frontier';\nexport const footer = 3;\n",
        "utf8",
      );
      const commitB = await commitTrialChanges(wtB.worktreeDir, {
        editablePaths: ["src/**"],
        message: "lane B shared edit",
      });
      frontierCommitRef = commitB.commitRef;
    } finally {
      await wtB.destroy();
    }

    // Lane A modifies the same line in src/shared.ts AND makes a clean edit to src/a.ts
    const wtA = await mgr.createTrialWorktree({
      repoId: "demo-repo",
      trialId: "trial-conflict-a",
      ref: initialCommit,
    });
    try {
      await fs.writeFile(
        path.join(wtA.worktreeDir, "src", "shared.ts"),
        "export const header = 1;\nexport const value = 'lane-a-wip';\nexport const footer = 3;\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(wtA.worktreeDir, "src", "a.ts"),
        "export const a = 42;\n",
        "utf8",
      );
      const preDraft = await checkpointWorktreeToRef(wtA.worktreeDir, draftRefA, {
        editablePaths: ["src/**"],
        baseCommitRef: initialCommit,
        message: "pre-rebase draft",
      });

      const rebased = await rebaseWorktreeOntoCommit(wtA.worktreeDir, {
        baseCommitRef: initialCommit,
        frontierCommitRef,
        editablePaths: ["src/**"],
        draftRefName: draftRefA,
      });

      assert.equal(rebased.kind, "conflict");
      assert.equal(rebased.baseCommitRef, frontierCommitRef);
      assert.deepEqual(rebased.conflictedFiles, ["src/shared.ts"]);
      assert.match(rebased.conflictSummary, /src\/shared\.ts/);
      assert.match(rebased.conflictSummary, /<{7}/);
      assert.match(rebased.conflictSummary, /={7}/);
      assert.match(rebased.conflictSummary, />{7}/);

      // Worktree HEAD is reset to frontierCommitRef; conflict markers are materialized on disk
      assert.equal(await runGit(["rev-parse", "HEAD"], wtA.worktreeDir), frontierCommitRef);
      const sharedContent = await fs.readFile(
        path.join(wtA.worktreeDir, "src", "shared.ts"),
        "utf8",
      );
      assert.match(sharedContent, /<{7}/);
      assert.match(sharedContent, /lane-b-frontier/);
      assert.match(sharedContent, /={7}/);
      assert.match(sharedContent, /lane-a-wip/);
      assert.match(sharedContent, />{7}/);

      // Clean non-conflicting edit in src/a.ts is preserved in wtA
      assert.equal(
        await fs.readFile(path.join(wtA.worktreeDir, "src", "a.ts"), "utf8"),
        "export const a = 42;\n",
      );

      // Draft ref was NOT overwritten with conflict markers
      const draftAfterConflict = await mgr.readWipDraftRef("demo-repo", runId, "lane-a");
      assert.equal(draftAfterConflict?.commitRef, preDraft.commitRef);

      // Worker resolves the conflict in-turn, computes tree state, and checkpoints cleanly onto frontierCommitRef
      await fs.writeFile(
        path.join(wtA.worktreeDir, "src", "shared.ts"),
        "export const header = 1;\nexport const value = 'resolved-a-and-b';\nexport const footer = 3;\n",
        "utf8",
      );
      const resolvedState = await computeWorktreeTreeState(wtA.worktreeDir, {
        baseCommitRef: frontierCommitRef,
        editablePaths: ["src/**"],
      });
      assert.equal(resolvedState.ok, true);
      assert.equal(resolvedState.dirty, true);
      assert.deepEqual(resolvedState.changedFiles, ["src/a.ts", "src/shared.ts"]);

      const resolvedCp = await checkpointWorktreeToRef(wtA.worktreeDir, draftRefA, {
        editablePaths: ["src/**"],
        baseCommitRef: frontierCommitRef,
        message: "resolved conflict draft",
      });
      assert.equal(resolvedCp.noop, false);
      assert.equal(resolvedCp.treeHash, resolvedState.treeHash);
      assert.deepEqual(resolvedCp.changedFiles, ["src/a.ts", "src/shared.ts"]);
    } finally {
      await wtA.destroy();
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("edge cases: revert-to-base checkpoint, mixed-scope shelve, identical frontier absorption, nested conflict materialization, and destructured readWipDraftRef", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-edges-"));
  const runId = "run_edges_01";
  const draftRef = runWipDraftRefName(runId, "lane-edge");

  try {
    const { initialCommit, mgr, mirrorDir } = await initRepoWithFiles(base, {
      "src/app.ts": "export const v = 1;\n",
      "src/obsolete.ts": "export const old = true;\n",
      "docs/guide.md": "# Guide\n",
    });

    // Destructured readWipDraftRef works without `this` binding
    const { readWipDraftRef } = mgr;
    assert.equal(await readWipDraftRef("demo-repo", runId, "lane-edge"), null);

    // 1. Revert-to-base on resumed draft clears diff and returns noop: true without throwing
    const wt1 = await mgr.createTrialWorktree({
      repoId: "demo-repo",
      trialId: "trial-edge-1",
      ref: initialCommit,
    });
    let draftSha = "";
    try {
      await fs.writeFile(
        path.join(wt1.worktreeDir, "src", "app.ts"),
        "export const v = 2;\n",
        "utf8",
      );
      const cp = await checkpointWorktreeToRef(wt1.worktreeDir, draftRef, {
        editablePaths: ["src/**"],
        baseCommitRef: initialCommit,
      });
      draftSha = cp.commitRef;
    } finally {
      await wt1.destroy();
    }

    const wt2 = await mgr.createTrialWorktree({
      repoId: "demo-repo",
      trialId: "trial-edge-2",
      ref: draftSha,
    });
    try {
      // Revert src/app.ts back to initialCommit content
      await fs.writeFile(
        path.join(wt2.worktreeDir, "src", "app.ts"),
        "export const v = 1;\n",
        "utf8",
      );
      const revertedState = await computeWorktreeTreeState(wt2.worktreeDir, {
        editablePaths: ["src/**"],
        baseCommitRef: initialCommit,
      });
      assert.equal(revertedState.ok, true);
      assert.equal(revertedState.dirty, false);
      assert.deepEqual(revertedState.changedFiles, []);

      const revertedCp = await checkpointWorktreeToRef(wt2.worktreeDir, draftRef, {
        editablePaths: ["src/**"],
        baseCommitRef: initialCommit,
      });
      assert.equal(revertedCp.noop, true);
      assert.equal(revertedCp.commitRef, initialCommit);
      assert.equal(
        (await readWipDraftRef("demo-repo", runId, "lane-edge"))?.commitRef,
        initialCommit,
      );

      // 2. Shelve with mixed allowed + disallowed edits skips disallowed files cleanly (never commits them!)
      await fs.writeFile(
        path.join(wt2.worktreeDir, "src", "app.ts"),
        "export const v = 3;\n",
        "utf8",
      );
      await fs.writeFile(path.join(wt2.worktreeDir, "docs", "guide.md"), "# Oops\n", "utf8");
      const shelveMixed = await shelveWorktreeToRef(
        wt2.worktreeDir,
        runShelvedWipRefName(runId, "lane-edge", 1),
        {
          editablePaths: ["src/**"],
          baseCommitRef: initialCommit,
        },
      );
      assert.equal(shelveMixed.shelved, true);
      assert.deepEqual(shelveMixed.changedFiles, ["src/app.ts"]);
      assert.deepEqual(shelveMixed.skippedDisallowedFiles, ["docs/guide.md"]);
      const shelvedDiffFiles = await runGit([
        "--git-dir",
        mirrorDir,
        "diff",
        "--name-only",
        initialCommit,
        shelveMixed.commitRef,
      ]);
      assert.equal(shelvedDiffFiles, "src/app.ts");

      // Strict mode still throws VALIDATION_ERROR on disallowed files
      await assert.rejects(
        () =>
          shelveWorktreeToRef(wt2.worktreeDir, runShelvedWipRefName(runId, "lane-edge", 2), {
            editablePaths: ["src/**"],
            baseCommitRef: initialCommit,
            strictEditablePaths: true,
          }),
        (err: unknown) => err instanceof ThermiteError && err.code === "VALIDATION_ERROR",
      );

      await resetWorktreeToCommit(wt2.worktreeDir, initialCommit);
    } finally {
      await wt2.destroy();
    }

    // 3. Frontier advances with same edit + rebase detects identical absorption (no empty commit)
    const wtFrontier = await mgr.createTrialWorktree({
      repoId: "demo-repo",
      trialId: "trial-edge-frontier",
      ref: initialCommit,
    });
    let frontierSha = "";
    try {
      await fs.writeFile(
        path.join(wtFrontier.worktreeDir, "src", "app.ts"),
        "export const v = 9;\n",
        "utf8",
      );
      frontierSha = (
        await commitTrialChanges(wtFrontier.worktreeDir, {
          editablePaths: ["src/**"],
          message: "frontier v=9",
        })
      ).commitRef;
    } finally {
      await wtFrontier.destroy();
    }

    const wtAbsorb = await mgr.createTrialWorktree({
      repoId: "demo-repo",
      trialId: "trial-edge-absorb",
      ref: initialCommit,
    });
    try {
      await fs.writeFile(
        path.join(wtAbsorb.worktreeDir, "src", "app.ts"),
        "export const v = 9;\n",
        "utf8",
      );
      const absorbed = await rebaseWorktreeOntoCommit(wtAbsorb.worktreeDir, {
        baseCommitRef: initialCommit,
        frontierCommitRef: frontierSha,
        editablePaths: ["src/**"],
      });
      assert.equal(absorbed.kind, "clean");
      assert.equal(absorbed.commitRef, frontierSha);
      assert.deepEqual(absorbed.changedFiles, []);

      // 4. Conflict with nested new file + deleted tracked file preserves both alongside conflict markers!
      await resetWorktreeToCommit(wtAbsorb.worktreeDir, initialCommit);
      await fs.writeFile(
        path.join(wtAbsorb.worktreeDir, "src", "app.ts"),
        "export const v = 777;\n",
        "utf8",
      );
      await fs.mkdir(path.join(wtAbsorb.worktreeDir, "src", "nested", "deep"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(wtAbsorb.worktreeDir, "src", "nested", "deep", "ok.ts"),
        "export const deep = 1;\n",
        "utf8",
      );
      await fs.rm(path.join(wtAbsorb.worktreeDir, "src", "obsolete.ts"));

      const conflictRes = await rebaseWorktreeOntoCommit(wtAbsorb.worktreeDir, {
        baseCommitRef: initialCommit,
        frontierCommitRef: frontierSha,
        editablePaths: ["src/**"],
      });
      assert.equal(conflictRes.kind, "conflict");
      assert.deepEqual(conflictRes.conflictedFiles, ["src/app.ts"]);
      assert.equal(
        await fs.readFile(
          path.join(wtAbsorb.worktreeDir, "src", "nested", "deep", "ok.ts"),
          "utf8",
        ),
        "export const deep = 1;\n",
      );
      assert.equal(
        await fs.access(path.join(wtAbsorb.worktreeDir, "src", "obsolete.ts")).then(
          () => true,
          () => false,
        ),
        false,
      );
    } finally {
      await wtAbsorb.destroy();
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("rebaseWorktreeOntoCommit legacy Git 2.39 fallback handles natural-base clean/conflict and non-ancestor rollback merges", async () => {
  assert.equal(
    isUnsupportedMergeBaseOptionError(
      "error: unknown option `merge-base=0123456789abcdef0123456789abcdef01234567'\nusage: git merge-tree [--write-tree] [<options>] <branch1> <branch2>",
    ),
    true,
  );
  assert.equal(isUnsupportedMergeBaseOptionError("fatal: not a git repository"), false);

  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-rebase-legacy-"));
  const runId = "run_rebase_legacy";
  const draftRefA = runWipDraftRefName(runId, "lane-a");

  try {
    const { initialCommit, mgr } = await initRepoWithFiles(base, {
      "src/a.ts": "export const a = 0;\n",
      "src/b.ts": "export const b = 0;\n",
      "src/shared.ts": "line1\nvalue=base\nline3\n",
    });

    // Advance frontier with commit B (touching src/b.ts and src/shared.ts)
    const wtB = await mgr.createTrialWorktree({
      repoId: "demo-repo",
      trialId: "trial-legacy-b",
      ref: initialCommit,
    });
    let frontierB = "";
    try {
      await fs.writeFile(path.join(wtB.worktreeDir, "src", "b.ts"), "export const b = 2;\n");
      await fs.writeFile(
        path.join(wtB.worktreeDir, "src", "shared.ts"),
        "line1\nvalue=frontier-b\nline3\n",
      );
      frontierB = (
        await commitTrialChanges(wtB.worktreeDir, {
          editablePaths: ["src/**"],
          message: "frontier B",
        })
      ).commitRef;
    } finally {
      await wtB.destroy();
    }

    // 1. Natural merge-base clean rebase without `--merge-base`
    const wtA = await mgr.createTrialWorktree({
      repoId: "demo-repo",
      trialId: "trial-legacy-a",
      ref: initialCommit,
    });
    try {
      await fs.writeFile(path.join(wtA.worktreeDir, "src", "a.ts"), "export const a = 1;\n");
      const cleanRes = await rebaseWorktreeOntoCommit(wtA.worktreeDir, {
        baseCommitRef: initialCommit,
        frontierCommitRef: frontierB,
        editablePaths: ["src/**"],
        draftRefName: draftRefA,
        forceLegacyMergeTree: true,
      });
      assert.equal(cleanRes.kind, "clean");
      assert.deepEqual(cleanRes.changedFiles, ["src/a.ts"]);
      assert.equal(
        await fs.readFile(path.join(wtA.worktreeDir, "src", "a.ts"), "utf8"),
        "export const a = 1;\n",
      );
      assert.equal(
        await fs.readFile(path.join(wtA.worktreeDir, "src", "b.ts"), "utf8"),
        "export const b = 2;\n",
      );

      // 2. Non-ancestor rollback rebase (`baseCommitRef = frontierB`, `frontierCommitRef = initialCommit`)
      // where `git merge-base frontier wip` would be `initialCommit`, NOT `frontierB`!
      // The 3-orphan-commit fallback must still replay ONLY `frontierB..wip` (src/a.ts = 99),
      // WITHOUT reintroducing frontierB's edits to src/b.ts or src/shared.ts!
      await resetWorktreeToCommit(wtA.worktreeDir, frontierB);
      await fs.writeFile(path.join(wtA.worktreeDir, "src", "a.ts"), "export const a = 99;\n");
      const rollbackRes = await rebaseWorktreeOntoCommit(wtA.worktreeDir, {
        baseCommitRef: frontierB,
        frontierCommitRef: initialCommit,
        editablePaths: ["src/**"],
        draftRefName: draftRefA,
        forceLegacyMergeTree: true,
      });
      assert.equal(rollbackRes.kind, "clean");
      assert.deepEqual(rollbackRes.changedFiles, ["src/a.ts"]);
      assert.equal(
        await fs.readFile(path.join(wtA.worktreeDir, "src", "a.ts"), "utf8"),
        "export const a = 99;\n",
      );
      assert.equal(
        await fs.readFile(path.join(wtA.worktreeDir, "src", "b.ts"), "utf8"),
        "export const b = 0;\n",
      );
      assert.equal(
        await fs.readFile(path.join(wtA.worktreeDir, "src", "shared.ts"), "utf8"),
        "line1\nvalue=base\nline3\n",
      );

      // 3. Same-line conflict via legacy fallback materializes markers onto frontier
      await resetWorktreeToCommit(wtA.worktreeDir, initialCommit);
      await fs.writeFile(
        path.join(wtA.worktreeDir, "src", "shared.ts"),
        "line1\nvalue=lane-a\nline3\n",
      );
      const conflictRes = await rebaseWorktreeOntoCommit(wtA.worktreeDir, {
        baseCommitRef: initialCommit,
        frontierCommitRef: frontierB,
        editablePaths: ["src/**"],
        draftRefName: draftRefA,
        forceLegacyMergeTree: true,
      });
      assert.equal(conflictRes.kind, "conflict");
      assert.deepEqual(conflictRes.conflictedFiles, ["src/shared.ts"]);
      assert.match(conflictRes.conflictSummary, /<{7}/);
      assert.match(conflictRes.conflictSummary, /frontier-b/);
      assert.match(conflictRes.conflictSummary, /lane-a/);
    } finally {
      await wtA.destroy();
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});
