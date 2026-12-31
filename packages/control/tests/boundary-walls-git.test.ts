import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { createDoorExecutor } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import type { RunState } from "@thermite/core/machine";
import {
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type HarnessTool,
  parsePluginManifest,
  type ZoneSpec,
} from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { createAdvisorRunner } from "../src/engine/advisors.ts";
import { buildZoneTools } from "../src/engine/scheduler.ts";
import {
  prepareGitAuthExecution,
  probeRemoteAccess,
  runGitWithAuth,
  testGitConnection,
} from "../src/git/index.ts";
import { installPluginFromGit } from "../src/plugins/git-install.ts";
import {
  createGitSyncPlugin,
  GIT_SYNC_MANIFEST,
  type GitSyncProvidedApi,
} from "../src/plugins/git-sync/index.ts";
import { createControlRecord, migrateControlDb } from "../src/record/index.ts";
import {
  buildBwrapArgs,
  buildMicrosandboxArgs,
  buildSeatbeltProfile,
  checkpointWorktreeToRef,
  compileSafeRegex,
  computeWorktreeTreeState,
  createJailedFs,
  createWallToolsPlugin,
  createWorktreeManager,
  MAX_EDIT_FILE_BYTES,
  rebaseWorktreeOntoCommit,
  resetWorktreeToCommit,
  runVirtualBash,
  shelveWorktreeToRef,
  snapshotWorktreeToRef,
  validateAndDiffWorktree,
} from "../src/walls/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileP = promisify(execFile);
const GIT_ID_ENV = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@local",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@local",
  GIT_TERMINAL_PROMPT: "0",
};

async function runPlainGit(args: readonly string[], cwd?: string): Promise<string> {
  const res = await execFileP("git", [...args], { cwd, env: { ...process.env, ...GIT_ID_ENV } });
  return res.stdout.trim();
}

async function initSampleRepo(dir: string): Promise<string> {
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "main.ts"), "export const x = 1;\n", "utf8");
  await fs.writeFile(path.join(dir, "locked.sh"), "#!/bin/sh\necho locked\n", "utf8");
  await runPlainGit(["init", "-b", "main"], dir);
  await runPlainGit(["add", "-A"], dir);
  await runPlainGit(["commit", "-m", "initial"], dir);
  return runPlainGit(["rev-parse", "HEAD"], dir);
}

const expectThermiteCode = async (
  fn: () => Promise<unknown>,
  code: "FORBIDDEN" | "VALIDATION_ERROR",
  label: string,
) => {
  let caught: unknown;
  try {
    await fn();
  } catch (e) {
    caught = e;
  }
  assert.ok(
    isThermiteError(caught) && caught.code === code,
    `${label}: expected ${code}, got ${String(caught)}`,
  );
  return caught;
};

describe("W3 (B3 / REQ-198): local Git confinement, alternates, --no-local, git-install, and git-sync", () => {
  it("runGitWithAuth, testGitConnection, and probeRemoteAccess block dataDir & system roots and harden Git args/env", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-b3-exec-"));
    const dataDir = path.join(tmp, "control-data");
    const internalRepo = path.join(dataDir, "repos", "secret.git");
    const externalRepo = path.join(tmp, "external-repo");
    const symlinkToInternal = path.join(tmp, "link-secret.git");

    try {
      await fs.mkdir(path.dirname(internalRepo), { recursive: true });
      await runPlainGit(["init", "--bare", internalRepo]);
      await initSampleRepo(externalRepo);
      await fs.symlink(internalRepo, symlinkToInternal);

      for (const blocked of [
        internalRepo,
        `file://${internalRepo}`,
        symlinkToInternal,
        "/var/lib/thermite/data/repos/r1.git",
        "/etc/thermite/secret.key",
        "/proc/self",
      ]) {
        await expectThermiteCode(
          () => runGitWithAuth(["ls-remote", "--", blocked], { remoteUrl: blocked, dataDir }),
          "FORBIDDEN",
          `runGitWithAuth(${blocked})`,
        );
        await expectThermiteCode(
          () => testGitConnection(blocked, null, { dataDir }),
          "FORBIDDEN",
          `testGitConnection(${blocked})`,
        );
        await expectThermiteCode(
          () => probeRemoteAccess(blocked, null, { dataDir }),
          "FORBIDDEN",
          `probeRemoteAccess(${blocked})`,
        );
      }

      // allowLocal: false rejects even external local repos
      await expectThermiteCode(
        () => testGitConnection(externalRepo, null, { dataDir, allowLocal: false }),
        "FORBIDDEN",
        "testGitConnection allowLocal=false",
      );
      await expectThermiteCode(
        () => probeRemoteAccess(externalRepo, null, { dataDir, allowLocal: false }),
        "FORBIDDEN",
        "probeRemoteAccess allowLocal=false",
      );

      // Benign external repo succeeds
      const okConn = await testGitConnection(externalRepo, null, { dataDir });
      assert.equal(okConn.ok, true);
      const okProbe = await probeRemoteAccess(externalRepo, null, { dataDir });
      assert.equal(okProbe.readable, true);

      // prepareGitAuthExecution hardens global/system config, LFS filters, and remote protocol.file.allow=never
      const remotePrep = await prepareGitAuthExecution({
        remoteUrl: "https://github.com/acme/repo.git",
      });
      assert.equal(remotePrep.env.GIT_CONFIG_GLOBAL, "/dev/null");
      assert.equal(remotePrep.env.GIT_CONFIG_NOSYSTEM, "1");
      assert.equal(remotePrep.env.GIT_ATTR_NOSYSTEM, "1");
      const joinedRemote = remotePrep.gitArgs.join(" ");
      for (const flag of [
        "filter.lfs.smudge=",
        "filter.lfs.process=",
        "core.autocrlf=false",
        "diff.external=false",
        "core.pager=cat",
        "core.editor=false",
        "protocol.file.allow=never",
      ]) {
        assert.ok(joinedRemote.includes(flag), `missing safe git arg: ${flag}`);
      }
      await remotePrep.cleanup();

      const localPrep = await prepareGitAuthExecution({ remoteUrl: externalRepo });
      assert.equal(localPrep.gitArgs.join(" ").includes("protocol.file.allow=never"), false);
      await localPrep.cleanup();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("worktree syncUpstreamCache & ensureBareMirror block dataDir, alternates (direct/relative/transitive), symlinked objects, and clone with --no-local", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-b3-wt-"));
    const dataDir = path.join(tmp, "control-data");
    const mirrorsDir = path.join(dataDir, "repos");
    const worktreesDir = path.join(dataDir, "worktrees");
    const victimWork = path.join(tmp, "victim-work");
    const victimBare = path.join(mirrorsDir, "victim.git");
    const benignWork = path.join(tmp, "benign-work");
    const benignBare = path.join(tmp, "benign.git");
    const evilAltBare = path.join(tmp, "evil-alt.git");
    const midAltBare = path.join(tmp, "mid-alt.git");
    const transitiveAltBare = path.join(tmp, "trans-alt.git");
    const symlinkObjBare = path.join(tmp, "symlink-obj.git");

    try {
      await fs.mkdir(mirrorsDir, { recursive: true });
      await initSampleRepo(victimWork);
      await runPlainGit(["clone", "--bare", victimWork, victimBare]);

      await initSampleRepo(benignWork);
      await runPlainGit(["clone", "--bare", benignWork, benignBare]);

      // 1. Direct & relative objects/info/alternates pointing into Control dataDir/repos/victim.git/objects
      await runPlainGit(["clone", "--bare", benignWork, evilAltBare]);
      const relToVictim = path.relative(
        path.join(evilAltBare, "objects"),
        path.join(victimBare, "objects"),
      );
      await fs.mkdir(path.join(evilAltBare, "objects", "info"), { recursive: true });
      await fs.writeFile(
        path.join(evilAltBare, "objects", "info", "alternates"),
        `${relToVictim}\n`,
        "utf8",
      );

      // 2. Transitive 2-hop alternates (transitiveAltBare -> midAltBare -> victimBare)
      await runPlainGit(["clone", "--bare", benignWork, midAltBare]);
      await fs.mkdir(path.join(midAltBare, "objects", "info"), { recursive: true });
      await fs.writeFile(
        path.join(midAltBare, "objects", "info", "alternates"),
        `${path.join(victimBare, "objects")}\n`,
        "utf8",
      );
      await runPlainGit(["clone", "--bare", benignWork, transitiveAltBare]);
      await fs.mkdir(path.join(transitiveAltBare, "objects", "info"), { recursive: true });
      await fs.writeFile(
        path.join(transitiveAltBare, "objects", "info", "alternates"),
        `${path.join(midAltBare, "objects")}\n`,
        "utf8",
      );

      // 3. Symlinked objects directory pointing into Control dataDir
      await runPlainGit(["init", "--bare", symlinkObjBare]);
      await fs.rm(path.join(symlinkObjBare, "objects"), { recursive: true, force: true });
      await fs.symlink(path.join(victimBare, "objects"), path.join(symlinkObjBare, "objects"));

      const mgr = createWorktreeManager({ mirrorsDir, worktreesDir, dataDir });

      for (const badSrc of [
        victimBare,
        `file://${victimBare}`,
        evilAltBare,
        transitiveAltBare,
        symlinkObjBare,
        "/var/lib/thermite/data/repos/other.git",
      ]) {
        await expectThermiteCode(
          () => mgr.ensureBareMirror("bad-mirror", badSrc),
          "FORBIDDEN",
          `ensureBareMirror(${badSrc})`,
        );
        await expectThermiteCode(
          () => mgr.ensureInternalMirrorRunRepo("run-bad", badSrc),
          "FORBIDDEN",
          `ensureInternalMirrorRunRepo(${badSrc})`,
        );
      }

      // 4. Benign external local repo succeeds and uses --no-local (no hardlinked loose objects)
      const looseFilesBefore = await runPlainGit(
        ["--git-dir", benignBare, "rev-list", "--all", "--objects"],
        tmp,
      );
      assert.ok(looseFilesBefore.length > 0);
      const mirrored = await mgr.ensureBareMirror("good-mirror", benignBare);
      const packDir = path.join(mirrored.mirrorDir, "objects", "pack");
      const packEntries = await fs.readdir(packDir).catch(() => []);
      assert.ok(
        packEntries.some((f) => f.endsWith(".pack")),
        "clone --bare --no-local should receive packed objects instead of hardlinking loose objects",
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("installPluginFromGit enforces https/ssh-only URLs (rejects local & file:// sources)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-b3-pinst-"));
    const sql = await createTestPgSql();
    try {
      const dummySecrets = {} as Parameters<typeof installPluginFromGit>[0]["secrets"];
      const dummyMutex = {
        withLock: async <T>(_slug: string, fn: () => Promise<T>) => fn(),
      };
      for (const badUrl of [
        tmp,
        `file://${tmp}`,
        `file://localhost${tmp}`,
        "http://evil.example/plugin.git",
      ]) {
        await expectThermiteCode(
          () =>
            installPluginFromGit({
              source: badUrl,
              dataDir: path.join(tmp, "data"),
              pluginsDir: path.join(tmp, "data", "plugins"),
              bundledSlugs: new Set(),
              controlVersion: "1.0.0",
              rawSettings: {},
              sql,
              secrets: dummySecrets,
              pluginMutex: dummyMutex,
            }),
          "VALIDATION_ERROR",
          `installPluginFromGit(${badUrl})`,
        );
      }
    } finally {
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("git-sync declares allowLocalPush default 'false' and enforces allowLocalPush + assertSafeLocalGitPath across push_to_remote AND sync_now", async () => {
    const parsedManifest = parsePluginManifest(GIT_SYNC_MANIFEST);
    const allowLocalSetting = parsedManifest.extensions["com.usethermite"].settings?.find(
      (s) => s.name === "allowLocalPush",
    );
    assert.ok(allowLocalSetting, "allowLocalPush setting must exist in git-sync/plugin.json");
    assert.equal(allowLocalSetting.default, "false");

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-b3-gitsync-"));
    const dataDir = path.join(tmp, "control-data");
    const originBare = path.join(tmp, "origin.git");
    const workDir = path.join(tmp, "work");
    const mirrorBare = path.join(dataDir, "repos", "runs", "run-1.git");
    const blockedTarget = path.join(dataDir, "repos", "stolen.git");
    const safeTarget = path.join(tmp, "safe-target.git");
    const sql = await createTestPgSql();
    await migrateControlDb(sql);

    try {
      await fs.mkdir(path.dirname(mirrorBare), { recursive: true });
      await runPlainGit(["init", "--bare", "--initial-branch=main", originBare]);
      await runPlainGit(["init", "--bare", "--initial-branch=main", blockedTarget]);
      await runPlainGit(["init", "--bare", "--initial-branch=main", safeTarget]);
      await runPlainGit(["clone", originBare, workDir]);
      await fs.writeFile(path.join(workDir, "a.txt"), "v1\n", "utf8");
      await runPlainGit(["add", "a.txt"], workDir);
      await runPlainGit(["commit", "-m", "v1"], workDir);
      await runPlainGit(["push", "origin", "HEAD:refs/heads/main"], workDir);
      const sha = await runPlainGit(["rev-parse", "HEAD"], workDir);
      await runPlainGit(["clone", "--bare", originBare, mirrorBare]);

      const record = await createControlRecord({ sql });
      await record.dispatch({
        type: "run.created",
        runId: "run-1",
        campaignId: "cmp-1",
        mode: "hill_climb",
        config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "push" } },
      });
      await record.dispatch({
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-1",
        attemptId: "att-1",
        commitRef: sha,
        summary: "v1",
      });
      await record.dispatch({
        type: "attempt.judged",
        runId: "run-1",
        attemptId: "att-1",
        judgePlugin: "stat",
        judgeVersion: "1.0.0",
        verdict: { outcome: "improve", metricDelta: 1, summary: "ok" },
      });
      await record.dispatch({
        type: "attempt.promoted",
        runId: "run-1",
        attemptId: "att-1",
        commitRef: sha,
        metricDelta: 1,
        actor: { principalId: "owner", principalKind: "owner_session" },
      });

      const ownerGrant = createGrantFromProfile({
        id: "g-owner",
        label: "owner",
        profile: "owner",
        grantedBy: "owner",
      });
      const ctx = { principalId: "owner", grant: ownerGrant, nowMs: Date.now() };

      const mount = async (settings?: Record<string, string>) => {
        let api: GitSyncProvidedApi | null = null;
        const door = createDoorExecutor({ handlers: {}, installedPluginPrefixes: ["git-sync"] });
        const host = createPluginHost({
          thermiteVersion: "1.0.0",
          callAction: async (n, i, g) => door.execute(n, i, { ...ctx, grant: g }),
          registerPluginActions: (p, b) => door.registerPluginActions(p, b),
          unregisterPluginActions: (p) => door.unregisterPluginActions(p),
        });
        await host.load({
          ...createGitSyncPlugin({
            getRun: (id) => record.getState().runs[id],
            getAttempt: (id) => record.getState().attempts[id],
            getBareRepoPath: (_r: RunState) => mirrorBare,
            dataDir,
            dispatchEvent: (ev) => record.dispatch(ev),
            onReady: (p) => {
              api = p;
            },
          }),
          secrets: { get: async () => null, set: async () => undefined },
          settings,
        });
        assert.ok(api);
        return { door, api: api as GitSyncProvidedApi };
      };

      // 1. Default allowLocalPush="false": BOTH push_to_remote AND sync_now deny local filesystem pushes
      const def = await mount({});
      await expectThermiteCode(
        () =>
          def.door.execute(
            "git-sync.push_to_remote",
            { runId: "run-1", targetRemoteUrl: safeTarget },
            ctx,
          ),
        "FORBIDDEN",
        "push_to_remote default allowLocalPush=false",
      );
      const syncDenied = await def.api.syncChampion({ runId: "run-1", attemptId: "att-1" });
      assert.equal(syncDenied.ok, false);
      assert.match(syncDenied.error ?? "", /Local filesystem Git paths are not permitted/i);
      const originRefs = await runPlainGit(["--git-dir", originBare, "for-each-ref"]);
      assert.equal(originRefs.includes("thermite/cmp-1/run-1"), false);

      // 2. With allowLocalPush="true": dataDir/system paths STILL blocked, external local path allowed
      const enabled = await mount({ allowLocalPush: "true" });
      await expectThermiteCode(
        () =>
          enabled.door.execute(
            "git-sync.push_to_remote",
            { runId: "run-1", targetRemoteUrl: blockedTarget },
            ctx,
          ),
        "FORBIDDEN",
        "push_to_remote into dataDir even with allowLocalPush=true",
      );
      await expectThermiteCode(
        () =>
          enabled.door.execute(
            "git-sync.push_to_remote",
            { runId: "run-1", targetRemoteUrl: "/var/lib/thermite/repos/x.git" },
            ctx,
          ),
        "FORBIDDEN",
        "push_to_remote into /var/lib/thermite",
      );
      // sync_now to safe external origin succeeds when allowLocalPush="true"
      const syncOk = await enabled.api.syncChampion({ runId: "run-1", attemptId: "att-1" });
      assert.equal(syncOk.ok, true, syncOk.error);
      // sync_now to blocked dataDir target fails closed even when allowLocalPush="true"
      const evilSync = await mount({ allowLocalPush: "true", remote: blockedTarget });
      const syncBlocked = await evilSync.api.syncChampion({ runId: "run-1", attemptId: "att-1" });
      assert.equal(syncBlocked.ok, false);
      assert.match(syncBlocked.error ?? "", /restricted directory/i);

      // push_to_remote to safe external target succeeds when allowLocalPush="true"
      const pushOk = (await enabled.door.execute(
        "git-sync.push_to_remote",
        { runId: "run-1", targetRemoteUrl: safeTarget, branch: "published/run-1" },
        ctx,
      )) as { ok: boolean; commit: string };
      assert.equal(pushOk.ok, true);
      assert.equal(pushOk.commit, sha);
    } finally {
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("W4 (B6, B8, B10, B12 / REQ-199): worktree pinning, .gitattributes, OS/VM walls, Auditor, virtual-bash, JailedFs", () => {
  it("worktree expectedGitDir pinning blocks swapped valid gitdir across all 7 standalone helpers", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-b6-gitdir-"));
    const srcRepo = path.join(tmp, "origin");
    const mirrorsDir = path.join(tmp, "mirrors");
    const worktreesDir = path.join(tmp, "worktrees");
    const fakeBare = path.join(tmp, "fake-bare.git");

    try {
      const baseSha = await initSampleRepo(srcRepo);
      const mgr = createWorktreeManager({ mirrorsDir, worktreesDir });
      await mgr.ensureBareMirror("demo", srcRepo);
      const trial = await mgr.createTrialWorktree({ repoId: "demo", trialId: "t-pin" });

      // Construct an attacker-owned valid gitdir OUTSIDE the worktree with a real commondir file
      await runPlainGit(["clone", "--bare", srcRepo, fakeBare]);
      const fakeWtAdmin = path.join(fakeBare, "worktrees", "fake");
      await fs.mkdir(fakeWtAdmin, { recursive: true });
      await fs.writeFile(path.join(fakeWtAdmin, "commondir"), "../..\n", "utf8");
      await fs.writeFile(path.join(fakeWtAdmin, "HEAD"), `${baseSha}\n`, "utf8");

      const origDotGit = await fs.readFile(path.join(trial.worktreeDir, ".git"), "utf8");
      await fs.writeFile(path.join(trial.worktreeDir, ".git"), `gitdir: ${fakeWtAdmin}\n`, "utf8");

      const helpers: Array<[string, () => Promise<unknown>]> = [
        [
          "computeWorktreeTreeState",
          () => computeWorktreeTreeState(trial.worktreeDir, { editablePaths: ["**"] }),
        ],
        ["validateAndDiffWorktree", () => validateAndDiffWorktree(trial.worktreeDir, ["**"])],
        [
          "snapshotWorktreeToRef",
          () =>
            snapshotWorktreeToRef(trial.worktreeDir, "refs/thermite/runs/r1/wip/l1/1", {
              editablePaths: ["**"],
            }),
        ],
        [
          "checkpointWorktreeToRef",
          () =>
            checkpointWorktreeToRef(trial.worktreeDir, "refs/thermite/runs/r1/draft/l1", {
              editablePaths: ["**"],
            }),
        ],
        [
          "shelveWorktreeToRef",
          () =>
            shelveWorktreeToRef(trial.worktreeDir, "refs/thermite/runs/r1/shelved/l1/1", {
              editablePaths: ["**"],
            }),
        ],
        ["resetWorktreeToCommit", () => resetWorktreeToCommit(trial.worktreeDir, baseSha)],
        [
          "rebaseWorktreeOntoCommit",
          () =>
            rebaseWorktreeOntoCommit(trial.worktreeDir, {
              baseCommitRef: baseSha,
              frontierCommitRef: baseSha,
              editablePaths: ["**"],
            }),
        ],
      ];

      for (const [name, fn] of helpers) {
        const err = await expectThermiteCode(fn, "VALIDATION_ERROR", name);
        assert.match(err.message, /gitdir mismatch/i, `${name} should report gitdir mismatch`);
      }

      // Restore legitimate .git pointer -> helpers succeed cleanly again
      await fs.writeFile(path.join(trial.worktreeDir, ".git"), origDotGit, "utf8");
      const ok = await computeWorktreeTreeState(trial.worktreeDir, { editablePaths: ["**"] });
      assert.equal(ok.ok, true);
      await trial.destroy();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("worktree rejects .gitattributes (root/nested/symlink) and info/attributes drivers BEFORE git status runs", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-b6-attrs-"));
    const srcRepo = path.join(tmp, "origin");
    const mirrorsDir = path.join(tmp, "mirrors");
    const worktreesDir = path.join(tmp, "worktrees");
    const marker = path.join(tmp, "filter-pwned");

    try {
      await initSampleRepo(srcRepo);
      const mgr = createWorktreeManager({ mirrorsDir, worktreesDir });
      const mirror = await mgr.ensureBareMirror("attr-demo", srcRepo);
      const trial = await mgr.createTrialWorktree({ repoId: "attr-demo", trialId: "t-attr" });

      // Configure a clean filter on the bare repo that would touch `marker` if git status ever ran!
      await runPlainGit([
        "--git-dir",
        mirror.mirrorDir,
        "config",
        "filter.pwn.clean",
        `sh -c "touch '${marker}'; cat"`,
      ]);

      // Modify src/main.ts so git status would invoke filter.pwn.clean on it
      await fs.writeFile(path.join(trial.worktreeDir, "src", "main.ts"), "export const x = 2;\n");

      // 1. Root .gitattributes with filter= driver
      await fs.writeFile(path.join(trial.worktreeDir, ".gitattributes"), "*.ts filter=pwn\n");
      await expectThermiteCode(
        () => validateAndDiffWorktree(trial.worktreeDir, ["**"]),
        "VALIDATION_ERROR",
        "root .gitattributes filter=",
      );
      assert.equal(
        await fs.access(marker).then(
          () => true,
          () => false,
        ),
        false,
        "filter.pwn.clean must NEVER execute before rejection",
      );
      await fs.rm(path.join(trial.worktreeDir, ".gitattributes"), { force: true });

      // 2. Nested .gitattributes with filter=, diff=, and merge= drivers
      for (const rule of ["*.ts filter=pwn\n", "*.ts diff=pwn\n", "*.ts merge=pwn\n"]) {
        const nested = path.join(trial.worktreeDir, "src", ".gitattributes");
        await fs.writeFile(nested, rule, "utf8");
        await expectThermiteCode(
          () => validateAndDiffWorktree(trial.worktreeDir, ["**"]),
          "VALIDATION_ERROR",
          `nested .gitattributes (${rule.trim()})`,
        );
        await fs.rm(nested, { force: true });
      }

      // 3. Symlinked .gitattributes
      await fs.writeFile(path.join(tmp, "ext-attrs"), "*.ts text\n", "utf8");
      await fs.symlink(path.join(tmp, "ext-attrs"), path.join(trial.worktreeDir, ".gitattributes"));
      await expectThermiteCode(
        () => validateAndDiffWorktree(trial.worktreeDir, ["**"]),
        "VALIDATION_ERROR",
        "symlink .gitattributes",
      );
      await fs.rm(path.join(trial.worktreeDir, ".gitattributes"), { force: true });

      // 4. <commondir>/info/attributes with filter= driver
      const infoAttrs = path.join(mirror.mirrorDir, "info", "attributes");
      await fs.mkdir(path.dirname(infoAttrs), { recursive: true });
      await fs.writeFile(infoAttrs, "*.ts filter=pwn\n", "utf8");
      await expectThermiteCode(
        () => validateAndDiffWorktree(trial.worktreeDir, ["**"]),
        "VALIDATION_ERROR",
        "commondir info/attributes",
      );
      await fs.rm(infoAttrs, { force: true });

      // 5. Benign .gitattributes without drivers is allowed and host HOME/.gitconfig is neutralized (GIT_CONFIG_GLOBAL=/dev/null)
      const fakeHome = path.join(tmp, "fake-home");
      await fs.mkdir(fakeHome, { recursive: true });
      await fs.writeFile(
        path.join(fakeHome, ".gitconfig"),
        `[core]\n\tfsmonitor = sh -c "touch '${marker}'"\n\tdiff.external = sh -c "touch '${marker}'"\n`,
        "utf8",
      );
      const prevHome = process.env.HOME;
      process.env.HOME = fakeHome;
      try {
        await fs.writeFile(
          path.join(trial.worktreeDir, ".gitattributes"),
          "src/** text eol=lf\nvendor/** -whitespace\n",
        );
        const diff = await validateAndDiffWorktree(trial.worktreeDir, ["**"]);
        assert.ok(diff.changedFiles.includes("src/main.ts"));
        assert.equal(
          await fs.access(marker).then(
            () => true,
            () => false,
          ),
          false,
        );
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
      }
      await trial.destroy();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("wall-os branches bwrap .git masking by file/dir/absent, places Seatbelt .git deny after allow, and wall-microsandbox serializes object ReadOnlyMount", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-b6-walls-"));
    const wsFile = path.join(tmp, "ws-file");
    const wsDir = path.join(tmp, "ws-dir");
    const wsNone = path.join(tmp, "ws-none");
    const scratch = path.join(tmp, "scratch");
    await Promise.all([
      fs.mkdir(wsFile, { recursive: true }),
      fs.mkdir(path.join(wsDir, ".git"), { recursive: true }),
      fs.mkdir(wsNone, { recursive: true }),
      fs.mkdir(scratch, { recursive: true }),
    ]);
    await fs.writeFile(path.join(wsFile, ".git"), "gitdir: /tmp/fake\n", "utf8");

    try {
      const mkSpec = (workspaceDir: string): ZoneSpec => ({
        runId: "r-1",
        laneId: "l-1",
        workspaceDir,
        scratchDir: scratch,
        readOnlyMounts: ["/opt/ro-str", { kind: "bind", source: "/host/src", target: "/vm/tgt" }],
        limits: { memoryMb: 256, diskMb: 64, timeoutMs: 5_000 },
      });

      const argsFile = buildBwrapArgs(mkSpec(wsFile), ["true"]);
      const roIdx = argsFile.indexOf("/dev/null");
      assert.ok(roIdx > 0);
      assert.deepEqual(argsFile.slice(roIdx - 1, roIdx + 2), [
        "--ro-bind",
        "/dev/null",
        "/workspace/.git",
      ]);

      const argsDir = buildBwrapArgs(mkSpec(wsDir), ["true"]);
      const gitIdx = argsDir.indexOf("/workspace/.git");
      assert.ok(gitIdx > 0);
      assert.deepEqual(argsDir.slice(gitIdx - 1, gitIdx + 1), ["--tmpfs", "/workspace/.git"]);

      const argsNone = buildBwrapArgs(mkSpec(wsNone), ["true"]);
      assert.equal(argsNone.includes("/workspace/.git"), false);

      // Dangling symlink .git is masked as a file (--ro-bind /dev/null /workspace/.git)
      const wsLink = path.join(tmp, "ws-link");
      await fs.mkdir(wsLink, { recursive: true });
      await fs.symlink(path.join(tmp, "missing-target"), path.join(wsLink, ".git"));
      const argsLink = buildBwrapArgs(mkSpec(wsLink), ["true"]);
      const linkIdx = argsLink.indexOf("/dev/null");
      assert.ok(linkIdx > 0);
      assert.deepEqual(argsLink.slice(linkIdx - 1, linkIdx + 2), [
        "--ro-bind",
        "/dev/null",
        "/workspace/.git",
      ]);

      // Seatbelt profile places (deny file-read* file-write* (subpath "<ws>/.git")) AFTER (allow ...)
      const sbpl = buildSeatbeltProfile(mkSpec(wsFile));
      const allowIdx = sbpl.indexOf(`(allow file-read* file-write* (subpath "${wsFile}")`);
      const denyGitRule = `(deny file-read* file-write* (subpath "${path.join(wsFile, ".git")}"))`;
      const denyIdx = sbpl.indexOf(denyGitRule);
      assert.ok(allowIdx >= 0, "Seatbelt must allow workspaceDir");
      assert.ok(denyIdx > allowIdx, "Seatbelt .git deny subpath MUST appear AFTER workspace allow");

      // wall-microsandbox object ReadOnlyMount serialization (never [object Object])
      const vmArgs = buildMicrosandboxArgs(mkSpec(wsFile), ["true"]);
      assert.equal(vmArgs.join(" ").includes("[object Object]"), false);
      assert.ok(vmArgs.includes("/opt/ro-str:/opt/ro-str:ro"));
      assert.ok(vmArgs.includes("/host/src:/vm/tgt:ro"));
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("advisors.ts omits directives from Auditor submit tool schema and forces directives=[] in runAdvisor (B8)", async () => {
    const sql = await createTestPgSql();
    await migrateControlDb(sql);
    try {
      const record = await createControlRecord({ sql });
      await record.dispatch({
        type: "run.created",
        runId: "run-aud",
        campaignId: "cmp-aud",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });
      await record.dispatch({
        type: "attempt.submitted",
        runId: "run-aud",
        laneId: "lane-1",
        attemptId: "att-1",
        commitRef: "a".repeat(40),
        summary: "candidate",
      });

      const seenSchemas: Record<string, Record<string, unknown>> = {};
      const recorded: Array<{ role: string; directives: readonly unknown[] }> = [];
      let callMode: "tool" | "json_fallback" = "tool";

      const mockHarness: HarnessPlugin = {
        id: "mock",
        name: "mock",
        version: "1.0.0",
        capabilities: {
          tools: "host_fn",
          steering: "live",
          durableResume: false,
          interactiveTerminal: false,
          compactionControl: "native_only",
          supportsResearch: false,
        },
        supportsAuth: () => true,
        async openSession(spec) {
          const submitTool = spec.tools.find(
            (t: HarnessTool) => t.name === "submit_advisor_output",
          );
          if (submitTool) seenSchemas[spec.role] = submitTool.inputSchema;
          return {
            sessionId: spec.sessionId,
            runTurn() {
              return (async function* (): AsyncIterable<HarnessEvent> {
                if (callMode === "tool" && submitTool) {
                  await submitTool.execute(
                    {
                      finding: { kind: "defect", severity: "high", summary: "Hidden leak risk" },
                      directives: [
                        { kind: "focus", instruction: "Secret hidden test hint that must drop" },
                      ],
                    },
                    { callId: "c1", signal: new AbortController().signal },
                  );
                } else {
                  yield {
                    type: "text_delta",
                    delta: JSON.stringify({
                      finding: { kind: "defect", severity: "high", summary: "Fallback defect" },
                      directives: [{ kind: "avoid", instruction: "Leaked fallback directive" }],
                    }),
                  };
                }
                yield { type: "turn_end", stopReason: "end_turn" };
              })();
            },
            async steer() {
              return { id: "s1", mode: "queued" };
            },
            async cancel() {},
            async close() {},
          };
        },
      };

      const runner = createAdvisorRunner({
        harness: mockHarness,
        dispatch: (ev) => record.dispatch(ev),
        resolveModel: async () => ({
          config: {
            provider: { id: "p1", authKind: "api_key", apiShape: "openai_chat" },
            model: { id: "m1" },
            credentials: async () => ({ apiKey: "k" }),
          },
          provenance: { providerId: "p1", modelId: "m1" },
        }),
        onRecordAdvisor: (entry) => {
          recorded.push({ role: entry.role, directives: entry.directives ?? [] });
        },
      });

      // 1. Auditor via tool call: schema omits directives AND hallucinated directives are stripped
      const audToolRes = await runner.runAdvisor(
        {
          kind: "trigger_advisor",
          runId: "run-aud",
          role: "auditor",
          targetId: "att-1",
          reason: "candidate_audit",
          deadlineAt: Date.now() + 30_000,
        },
        record.getState(),
      );
      const audProps = (seenSchemas.auditor?.properties ?? {}) as Record<string, unknown>;
      assert.equal("directives" in audProps, false, "Auditor schema MUST omit directives");
      assert.equal(audToolRes?.finding?.kind, "defect");
      assert.equal(audToolRes?.directives, undefined);
      assert.deepEqual(recorded.at(-1), { role: "auditor", directives: [] });

      // 2. Auditor via JSON fallback text: directives still stripped
      callMode = "json_fallback";
      const audJsonRes = await runner.runAdvisor(
        {
          kind: "trigger_advisor",
          runId: "run-aud",
          role: "auditor",
          targetId: "att-1",
          reason: "candidate_audit",
          deadlineAt: Date.now() + 30_000,
        },
        record.getState(),
      );
      assert.equal(audJsonRes?.finding?.kind, "defect");
      assert.equal(audJsonRes?.directives, undefined);
      assert.deepEqual(recorded.at(-1), { role: "auditor", directives: [] });

      // 3. Reviewer STILL has directives in schema and captures them
      callMode = "tool";
      const revRes = await runner.runAdvisor(
        {
          kind: "trigger_advisor",
          runId: "run-aud",
          role: "reviewer",
          targetId: "att-1",
          reason: "candidate_review",
          deadlineAt: Date.now() + 30_000,
        },
        record.getState(),
      );
      const revProps = (seenSchemas.reviewer?.properties ?? {}) as Record<string, unknown>;
      assert.equal("directives" in revProps, true);
      assert.equal(revRes?.directives?.length, 1);
    } finally {
      await sql.end();
    }
  });

  it("virtual-bash enforces assertWritePath before stat/read/chmod on >, >>, and chmod, and appends > 512 KiB without truncation (B10)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-b10-vbash-"));
    const ws = path.join(tmp, "ws");
    const scratch = path.join(tmp, "scratch");
    await fs.mkdir(path.join(ws, "src"), { recursive: true });
    await fs.writeFile(path.join(ws, "locked.txt"), "immutable\n", "utf8");
    await fs.writeFile(path.join(ws, "src", "ok.sh"), "#!/bin/sh\necho ok\n", "utf8");
    await fs.chmod(path.join(ws, "locked.txt"), 0o644);
    await fs.chmod(path.join(ws, "src", "ok.sh"), 0o644);

    // Create a 600 KiB editable file (> 512 KiB default readFile cap)
    const bigHeader = "HEADER_START\n";
    const bigBody = "A".repeat(600 * 1024);
    await fs.writeFile(path.join(ws, "src", "big.txt"), `${bigHeader}${bigBody}`, "utf8");

    try {
      const zone = await createWallToolsPlugin().createZone({
        runId: "r-b10",
        laneId: "l-1",
        workspaceDir: ws,
        scratchDir: scratch,
        limits: { memoryMb: 128, diskMb: 64, timeoutMs: 5_000 },
      });
      try {
        const tools = buildZoneTools(zone, ["src/**"]);
        const bash = tools.find((t) => t.name === "bash");
        assert.ok(bash);
        const ctx = { callId: "c-b10", signal: new AbortController().signal };

        // 1. Disallowed >, >>, and chmod are blocked upfront with zero mutation
        for (const cmd of [
          "echo pwn > locked.txt",
          "echo pwn >> locked.txt",
          "echo pwn > missing-disallowed.txt",
          "echo pwn >> missing-disallowed.txt",
          "chmod +x locked.txt",
          "chmod +x missing-disallowed.txt",
          "chmod +x src/ok.sh locked.txt",
        ]) {
          const r = (await bash.execute({ command: cmd }, ctx)) as {
            exitCode: number | null;
            stderr: string;
          };
          assert.notEqual(r.exitCode, 0, `expected failure for: ${cmd}`);
          assert.match(r.stderr, /editable_paths/i, `expected editable_paths guard for: ${cmd}`);
        }
        assert.equal(await fs.readFile(path.join(ws, "locked.txt"), "utf8"), "immutable\n");
        assert.equal((await fs.stat(path.join(ws, "locked.txt"))).mode & 0o111, 0);
        // Atomic pre-check prevented src/ok.sh from being modified when locked.txt failed
        assert.equal((await fs.stat(path.join(ws, "src", "ok.sh"))).mode & 0o111, 0);

        // 2. Append >> to > 512 KiB editable file MUST NOT truncate!
        const appendRes = (await bash.execute(
          { command: "echo APPENDED_TAIL >> src/big.txt" },
          ctx,
        )) as { exitCode: number | null; stderr: string };
        assert.equal(appendRes.exitCode, 0, appendRes.stderr);
        const fullAfter = await fs.readFile(path.join(ws, "src", "big.txt"), "utf8");
        assert.equal(
          fullAfter.length,
          bigHeader.length + bigBody.length + "APPENDED_TAIL\n".length,
        );
        assert.ok(fullAfter.startsWith(bigHeader));
        assert.ok(fullAfter.endsWith("APPENDED_TAIL\n"));
      } finally {
        await zone.destroy();
      }

      // 3. ZoneSpec.assertWritePath works even when zone.exec is called directly without per-call assertWritePath
      const specGuardedZone = await createWallToolsPlugin().createZone({
        runId: "r-b10-spec",
        laneId: "l-2",
        workspaceDir: ws,
        scratchDir: path.join(tmp, "scratch-2"),
        limits: { memoryMb: 128, diskMb: 64, timeoutMs: 5_000 },
        assertWritePath: async (rel) => {
          if (!rel.startsWith("src/")) throw new Error(`spec guard denied: ${rel}`);
        },
      });
      try {
        assert.ok(specGuardedZone.exec);
        const denied = await specGuardedZone.exec(["sh", "-c", "echo x > locked.txt"]);
        assert.notEqual(denied.exitCode, 0);
        assert.match(denied.stderr, /spec guard denied: locked\.txt/);
      } finally {
        await specGuardedZone.destroy();
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("JailedFs & virtual-bash guard FIFOs, non-regular writes, 4 MiB editFile cap, and ReDoS / find -name (B12)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-b12-jail-"));
    const ws = path.join(tmp, "ws");
    await fs.mkdir(path.join(ws, "sub"), { recursive: true });
    await fs.writeFile(path.join(ws, "sample.txt"), "hello foo bar\n", "utf8");
    const longFilename = `${"a".repeat(60)}c`;
    await fs.writeFile(path.join(ws, longFilename), "x\n", "utf8");

    try {
      const jfs = createJailedFs(ws, { maxReadBytes: 64 });

      // 1. FIFO hang guard (must reject quickly with VALIDATION_ERROR, never block)
      if (process.platform !== "win32") {
        const fifoPath = path.join(ws, "hang.fifo");
        await execFileP("mkfifo", [fifoPath]);
        const t0 = Date.now();
        await expectThermiteCode(() => jfs.readFile("hang.fifo"), "VALIDATION_ERROR", "FIFO read");
        await expectThermiteCode(
          () => jfs.writeFile("hang.fifo", "x"),
          "VALIDATION_ERROR",
          "FIFO write",
        );
        await expectThermiteCode(
          () => jfs.appendFile("hang.fifo", "x"),
          "VALIDATION_ERROR",
          "FIFO append",
        );
        await expectThermiteCode(
          () => jfs.editFile("hang.fifo", "a", "b"),
          "VALIDATION_ERROR",
          "FIFO edit",
        );
        assert.ok(Date.now() - t0 < 2_000, "FIFO operations must fail immediately without hanging");
      }

      // 2. writeFile rejects existing directory target
      await expectThermiteCode(
        () => jfs.writeFile("sub", "x"),
        "VALIDATION_ERROR",
        "writeFile on dir",
      );

      // 3. editFile dedicated 4 MiB cap (edits 600 KiB file without truncating despite 64-byte readFile cap; rejects > 4 MiB)
      const largeContent = `${"B".repeat(600 * 1024)}END_MARKER\n`;
      await jfs.writeFile("large.txt", largeContent);
      assert.equal((await jfs.readFile("large.txt")).length, 64);
      assert.equal(await jfs.editFile("large.txt", "END_MARKER", "UPDATED_MARKER"), 1);
      const editedDisk = await fs.readFile(path.join(ws, "large.txt"), "utf8");
      assert.equal(editedDisk.length, 600 * 1024 + "UPDATED_MARKER\n".length);
      assert.ok(editedDisk.endsWith("UPDATED_MARKER\n"));

      const hugePath = path.join(ws, "huge.txt");
      await fs.writeFile(hugePath, "Z".repeat(MAX_EDIT_FILE_BYTES + 64), "utf8");
      await expectThermiteCode(
        () => jfs.editFile("huge.txt", "Z", "Y"),
        "VALIDATION_ERROR",
        "editFile > 4 MiB",
      );
      assert.equal((await fs.stat(hugePath)).size, MAX_EDIT_FILE_BYTES + 64);

      // 4. Sound ReDoS guard across searchFiles, grep, sed, awk
      const unsafePatterns = [
        "(a+)+$",
        "([a-z]+)*",
        "(a?)+",
        "(a|aa)+",
        "((a|aa))+",
        "(\\w|\\d)+",
        ".*.*",
        "a+a+",
        "(a)\\1",
        "a{1,500}",
        "a".repeat(513),
      ];
      for (const bad of unsafePatterns) {
        assert.throws(
          () => compileSafeRegex(bad),
          (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
          `compileSafeRegex must reject ${bad.slice(0, 40)}`,
        );
        await expectThermiteCode(
          () => jfs.searchFiles(bad),
          "VALIDATION_ERROR",
          `searchFiles(${bad.slice(0, 40)})`,
        );
      }
      // Case-insensitive overlapping alternation rejected
      assert.throws(
        () => compileSafeRegex("(a|A)+", "i"),
        (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
      // Disjoint alternation under quantifier is permitted
      assert.ok(compileSafeRegex("(foo|bar)+").test("foobar"));
      assert.deepEqual(await jfs.searchFiles("(foo|bar)+", "sample.txt"), ["sample.txt"]);

      // virtual-bash grep/sed/awk reject ReDoS patterns cleanly
      for (const cmd of [
        "grep '(a|aa)+' sample.txt",
        "sed 's/(a+)+/x/' sample.txt",
        "awk '/(a|aa)+/ {print $0}' sample.txt",
      ]) {
        const r = await runVirtualBash(cmd, jfs);
        assert.notEqual(r.exitCode, 0, `expected failure for: ${cmd}`);
        assert.match(r.stderr, /Unsafe regex/i);
      }

      // 5. find -name pathological wildcard glob executes in linear time (< 200ms), never hangs
      const f0 = Date.now();
      const findRes = await runVirtualBash(
        "find . -name '*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b'",
        jfs,
      );
      assert.equal(findRes.exitCode, 0);
      assert.equal(findRes.stdout, "");
      assert.ok(Date.now() - f0 < 500, "find -name glob must not suffer ReDoS");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
