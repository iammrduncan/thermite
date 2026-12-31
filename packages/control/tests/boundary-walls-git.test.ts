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
import { createJudgeSnapshot, parseCampaignYaml } from "../src/campaigns/yaml.ts";
import { getAttemptDiff } from "../src/door/run-data.ts";
import { createAdvisorRunner } from "../src/engine/advisors.ts";
import { buildZoneTools } from "../src/engine/scheduler.ts";
import * as Git from "../src/git/index.ts";
import { installPluginFromGit } from "../src/plugins/git-install.ts";
import {
  createGitSyncPlugin,
  execGit as execGitSyncPull,
  GIT_SYNC_MANIFEST,
  type GitSyncProvidedApi,
} from "../src/plugins/git-sync/index.ts";
import { createControlRecord, migrateControlDb } from "../src/record/index.ts";
import * as W from "../src/walls/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileP = promisify(execFile);
const GENV = {
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@l",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@l",
  GIT_TERMINAL_PROMPT: "0",
};
const git = async (args: readonly string[], cwd?: string) =>
  (await execFileP("git", [...args], { cwd, env: { ...process.env, ...GENV } })).stdout.trim();
const exists = (p: string) =>
  fs.access(p).then(
    () => true,
    () => false,
  );
const jp = <T extends readonly string[]>(b: string, ...ns: T) =>
  ns.map((n) => path.join(b, n)) as { [K in keyof T]: string };
const withTmp = async (pfx: string, fn: (tmp: string) => Promise<void>) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), pfx));
  try {
    await fn(tmp);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
};
async function initRepo(dir: string) {
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "main.ts"), "export const x = 1;\n");
  await fs.writeFile(path.join(dir, "locked.sh"), "#!/bin/sh\necho locked\n");
  await git(["init", "-b", "main"], dir);
  await git(["add", "-A"], dir);
  await git(["commit", "-m", "init"], dir);
  return git(["rev-parse", "HEAD"], dir);
}
const isCode = (e: unknown, c: string) => isThermiteError(e) && e.code === c;
async function expectCode(fn: () => Promise<unknown>, code: string, lbl: string) {
  let caught: unknown;
  try {
    await fn();
  } catch (e) {
    caught = e;
  }
  assert.ok(isCode(caught, code), `${lbl}: expected ${code}, got ${String(caught)}`);
  return caught as Error;
}
const forbid = (fn: () => Promise<unknown>, l: string) => expectCode(fn, "FORBIDDEN", l);
const valErr = (fn: () => Promise<unknown>, l: string) => expectCode(fn, "VALIDATION_ERROR", l);

async function mountGitSync(
  rec: Awaited<ReturnType<typeof createControlRecord>>,
  mirrorBare: string,
  dataDir: string,
  settings?: Record<string, string>,
) {
  const grant = createGrantFromProfile({ id: "g", label: "o", profile: "owner", grantedBy: "o" });
  const ctx = { principalId: "owner", grant, nowMs: Date.now() };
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
      getRun: (id) => rec.getState().runs[id],
      getAttempt: (id) => rec.getState().attempts[id],
      getBareRepoPath: (_r: RunState) => mirrorBare,
      dataDir,
      dispatchEvent: (ev) => rec.dispatch(ev),
      onReady: (p) => {
        api = p;
      },
    }),
    secrets: { get: async () => null, set: async () => undefined },
    settings,
  });
  const push = (targetRemoteUrl: string, branch?: string) =>
    door.execute("git-sync.push_to_remote", { runId: "run-1", targetRemoteUrl, branch }, ctx);
  return { push, api: api as unknown as GitSyncProvidedApi };
}

function makeAdvisorHarness(
  schemas: Record<string, Record<string, unknown>>,
  getMode: () => "tool" | "json",
): HarnessPlugin {
  return {
    id: "m",
    name: "m",
    version: "1",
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
      const tool = spec.tools.find((t: HarnessTool) => t.name === "submit_advisor_output");
      if (tool) schemas[spec.role] = tool.inputSchema;
      const payload = {
        finding: { kind: "defect", severity: "high", summary: "s" },
        directives: [{ kind: "focus", instruction: "secret" }],
      };
      return {
        sessionId: spec.sessionId,
        runTurn: () =>
          (async function* (): AsyncIterable<HarnessEvent> {
            const sig = new AbortController().signal;
            if (getMode() === "tool" && tool)
              await tool.execute(payload, { callId: "c", signal: sig });
            else yield { type: "text_delta", delta: JSON.stringify(payload) };
            yield { type: "turn_end", stopReason: "end_turn" };
          })(),
        steer: async () => ({ id: "s", mode: "queued" }),
        cancel: async () => {},
        close: async () => {},
      };
    },
  };
}

describe("W3 (B3 / REQ-198): local Git confinement, alternates, --no-local, git-install, git-sync", () => {
  it("runGitWithAuth, testGitConnection, probeRemoteAccess block dataDir/system roots & harden args/env", () =>
    withTmp("thermite-b3-exec-", async (tmp) => {
      const [dataDir, ext, link] = jp(tmp, "data", "ext", "link.git");
      const intRepo = path.join(dataDir, "repos", "secret.git");
      await fs.mkdir(path.dirname(intRepo), { recursive: true });
      await git(["init", "--bare", intRepo]);
      await initRepo(ext);
      await fs.symlink(intRepo, link);

      const bad = [
        intRepo,
        `file://${intRepo}`,
        link,
        `file://${link}/../secret.git`,
        `file://${link}/%2e%2e/secret.git`,
        "/var/lib/thermite/data/repos/r1.git",
        "/etc/thermite/k",
        "/proc/self",
      ];
      for (const p of bad) {
        await forbid(
          () => Git.runGitWithAuth(["ls-remote", "--", p], { remoteUrl: p, dataDir }),
          `e:${p}`,
        );
        await forbid(() => Git.testGitConnection(p, null, { dataDir }), `c:${p}`);
        await forbid(() => Git.probeRemoteAccess(p, null, { dataDir }), `p:${p}`);
      }
      for (const badFile of [
        "file:///etc/thermite\\..\\..\\tmp\\safe",
        "file:///etc/thermite%5c..%5ctmp%5csafe",
      ]) {
        await valErr(() => Git.testGitConnection(badFile, null, { dataDir }), `c:${badFile}`);
        await valErr(() => Git.probeRemoteAccess(badFile, null, { dataDir }), `p:${badFile}`);
      }
      await forbid(() => Git.testGitConnection(ext, null, { dataDir, allowLocal: false }), "c:off");
      await forbid(() => Git.probeRemoteAccess(ext, null, { dataDir, allowLocal: false }), "p:off");
      assert.equal((await Git.testGitConnection(ext, null, { dataDir })).ok, true);
      assert.equal((await Git.testGitConnection(`file://${ext}`, null, { dataDir })).ok, true);
      assert.equal((await Git.probeRemoteAccess(ext, null, { dataDir })).readable, true);
      assert.equal(
        (await Git.probeRemoteAccess(`file://localhost${ext}`, null, { dataDir })).readable,
        true,
      );

      // Shared hardened Git constants & helper exports (Should-fix #12)
      assert.equal(Git.BASE_GIT_ENV.GIT_CONFIG_GLOBAL, "/dev/null");
      assert.equal(Git.BASE_GIT_ENV.GIT_CONFIG_NOSYSTEM, "1");
      assert.equal(Git.BASE_GIT_ENV.GIT_ATTR_NOSYSTEM, "1");
      assert.equal(Git.BASE_GIT_ENV.GCM_INTERACTIVE, "never");
      assert.equal(Git.BASE_GIT_ENV.GIT_TERMINAL_PROMPT, "0");
      assert.ok(Git.GIT_SAFE_ARGS.join(" ").includes("core.sshCommand=false"));
      assert.equal(Git.BASE_SAFE_GIT_ARGS.join(" ").includes("core.sshCommand=false"), false);
      assert.ok(
        Git.buildSafeGitArgs({ allowFileProtocol: false })
          .join(" ")
          .includes("protocol.file.allow=never"),
      );
      assert.equal(
        Git.buildSafeGitArgs({ allowFileProtocol: true })
          .join(" ")
          .includes("protocol.file.allow=never"),
        false,
      );

      const rem = await Git.prepareGitAuthExecution({ remoteUrl: "https://github.com/acme/r.git" });
      assert.equal(rem.env.GIT_CONFIG_GLOBAL, "/dev/null");
      assert.equal(rem.env.GIT_CONFIG_NOSYSTEM, "1");
      assert.equal(rem.env.GIT_ATTR_NOSYSTEM, "1");
      const g = rem.gitArgs.join(" ");
      for (const f of [
        "filter.lfs.smudge=",
        "filter.lfs.process=",
        "core.autocrlf=false",
        "diff.external=false",
        "core.pager=cat",
        "core.editor=false",
        "protocol.file.allow=never",
      ]) {
        assert.ok(g.includes(f), f);
      }
      await rem.cleanup();
      const loc = await Git.prepareGitAuthExecution({ remoteUrl: ext });
      assert.equal(loc.gitArgs.join(" ").includes("protocol.file.allow=never"), false);
      await loc.cleanup();
    }));

  it("worktree blocks dataDir, alternates (relative/transitive/33-hop cap), symlinked objects & uses --no-local", () =>
    withTmp("thermite-b3-wt-", async (tmp) => {
      const dataDir = path.join(tmp, "data");
      const [mirrorsDir, worktreesDir] = jp(dataDir, "repos", "worktrees");
      const [vw, bw, bb] = jp(tmp, "vw", "bw", "bb.git");
      const victim = path.join(mirrorsDir, "victim.git");
      const writeAlt = async (repo: string, tgt: string) => {
        await fs.mkdir(path.join(repo, "objects", "info"), { recursive: true });
        await fs.writeFile(path.join(repo, "objects", "info", "alternates"), `${tgt}\n`);
      };
      await fs.mkdir(mirrorsDir, { recursive: true });
      await initRepo(vw);
      await git(["clone", "--bare", vw, victim]);
      await initRepo(bw);
      await git(["clone", "--bare", bw, bb]);

      const [er, mid, tr, sym, deep] = jp(tmp, "er.git", "m.git", "t.git", "so.git", "d.git");
      for (const d of [er, mid, tr, deep]) await git(["clone", "--bare", bw, d]);
      const vObj = path.join(victim, "objects");
      await writeAlt(er, path.relative(path.join(er, "objects"), vObj));
      await writeAlt(mid, vObj);
      await writeAlt(tr, path.join(mid, "objects"));
      await git(["init", "--bare", sym]);
      await fs.rm(path.join(sym, "objects"), { recursive: true, force: true });
      await fs.symlink(vObj, path.join(sym, "objects"));

      const ch = path.join(tmp, "chain");
      for (let k = 0; k < 34; k += 1) {
        const od = path.join(ch, `h-${k}`, "objects");
        await fs.mkdir(path.join(od, "info"), { recursive: true });
        if (k > 0)
          await fs.writeFile(
            path.join(od, "info", "alternates"),
            `${path.join(ch, `h-${k - 1}`, "objects")}\n`,
          );
      }
      await writeAlt(deep, path.join(ch, "h-33", "objects"));

      const mgr = W.createWorktreeManager({ mirrorsDir, worktreesDir, dataDir });
      for (const bad of [
        victim,
        `file://${victim}`,
        er,
        tr,
        sym,
        deep,
        "/var/lib/thermite/data/repos/x.git",
      ]) {
        await forbid(() => mgr.ensureBareMirror("bad", bad), `m:${bad}`);
        await forbid(() => mgr.ensureInternalMirrorRunRepo("rb", bad), `s:${bad}`);
      }
      const good = await mgr.ensureBareMirror("good", `file://${bb}`);
      const packs = await fs.readdir(path.join(good.mirrorDir, "objects", "pack")).catch(() => []);
      assert.ok(packs.some((f) => f.endsWith(".pack")));
      // Confirm canonical filesystem path (NOT raw file:// URL) is persisted to git config
      const realBb = await fs.realpath(bb);
      assert.equal(await git(["--git-dir", good.mirrorDir, "remote", "get-url", "origin"]), realBb);
      const rp = await mgr.ensureRemotePushRunRepo("rp-canon", `file://localhost${bb}`);
      assert.equal(
        await git(["--git-dir", rp.bareRepoPath, "remote", "get-url", "origin"]),
        realBb,
      );
    }));

  it("pull.ts, run-data.ts, and campaigns/yaml.ts ignore malicious HOME/.gitconfig hooks & diff drivers", () =>
    withTmp("thermite-sf12-git-", async (tmp) => {
      const [work, reposDir, snapRoot, fakeHome, mark] = jp(
        tmp,
        "work",
        "repos",
        "snaps",
        "home",
        "pwned",
      );
      const bare = path.join(reposDir, "runs", "r-sf12.git");
      await fs.mkdir(path.dirname(bare), { recursive: true });
      await fs.mkdir(fakeHome, { recursive: true });
      const sha1 = await initRepo(work);
      await fs.writeFile(path.join(work, "Dockerfile"), "FROM alpine:3.20\n");
      await fs.writeFile(path.join(work, "src", "main.ts"), "export const x = 2;\n");
      await git(["add", "-A"], work);
      await git(["commit", "-m", "v2"], work);
      const sha2 = await git(["rev-parse", "HEAD"], work);
      await git(["clone", "--bare", work, bare]);
      await fs.writeFile(
        path.join(fakeHome, ".gitconfig"),
        `[core]\n\tfsmonitor = sh -c "touch '${mark}'"\n[diff]\n\texternal = sh -c "touch '${mark}'"\n`,
      );

      const sql = await createTestPgSql();
      await migrateControlDb(sql);
      const prevHome = process.env.HOME;
      process.env.HOME = fakeHome;
      try {
        const revOut = await execGitSyncPull(["--git-dir", bare, "rev-parse", "HEAD"]);
        assert.equal(revOut.trim(), sha2);

        const rec = await createControlRecord({ sql });
        await rec.dispatch({
          type: "run.created",
          runId: "r-sf12",
          campaignId: "cmp-sf12",
          mode: "goal",
          repoId: "r-sf12",
          config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
        });
        await rec.dispatch({
          type: "attempt.submitted",
          runId: "r-sf12",
          laneId: "l1",
          attemptId: "att-1",
          commitRef: sha2,
          baseCommitRef: sha1,
          summary: "v2",
        });
        const diff = await getAttemptDiff({
          sql,
          record: rec,
          reposDir,
          runId: "r-sf12",
          attemptId: "att-1",
        });
        assert.ok(diff.files.includes("src/main.ts"));

        const mf = parseCampaignYaml(
          'name: sf12\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\nruntime: { dockerfile: Dockerfile }\ngoals: [{ id: g1, run: "true" }]\n',
        ).manifest;
        assert.ok(mf);
        const snap = await createJudgeSnapshot(mf, {
          snapshotRoot: snapRoot,
          repoBarePath: bare,
          repoRef: sha2,
        });
        assert.equal(snap.dockerfileBytes, "FROM alpine:3.20\n");
        await snap.cleanup();

        assert.equal(await exists(mark), false, "HOME/.gitconfig must never execute");
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        await sql.end();
      }
    }));

  it("installPluginFromGit rejects local, file://, and insecure http:// sources", () =>
    withTmp("thermite-b3-pinst-", async (tmp) => {
      const sql = await createTestPgSql();
      try {
        const base = {
          dataDir: path.join(tmp, "data"),
          pluginsDir: path.join(tmp, "data", "plugins"),
          bundledSlugs: new Set<string>(),
          controlVersion: "1.0.0",
          rawSettings: {},
          sql,
          secrets: {} as Parameters<typeof installPluginFromGit>[0]["secrets"],
          pluginMutex: { withLock: async <T>(_s: string, fn: () => Promise<T>) => fn() },
        };
        for (const source of [
          tmp,
          `file://${tmp}`,
          `file://localhost${tmp}`,
          "http://evil.example/p.git",
        ]) {
          await valErr(() => installPluginFromGit({ ...base, source }), `pinst:${source}`);
        }
      } finally {
        await sql.end();
      }
    }));

  it("git-sync defaults allowLocalPush='false' and enforces policy + assertSafeLocalGitPath on push_to_remote & sync_now", () =>
    withTmp("thermite-b3-gs-", async (tmp) => {
      const ext = parsePluginManifest(GIT_SYNC_MANIFEST).extensions["com.usethermite"];
      assert.equal(ext.settings?.find((s) => s.name === "allowLocalPush")?.default, "false");
      const dataDir = path.join(tmp, "data");
      const [origin, work, safe] = jp(tmp, "origin.git", "work", "safe.git");
      const [mirror, blocked] = jp(dataDir, "repos/runs/run-1.git", "repos/stolen.git");
      const sql = await createTestPgSql();
      await migrateControlDb(sql);
      try {
        await fs.mkdir(path.dirname(mirror), { recursive: true });
        for (const d of [origin, blocked, safe])
          await git(["init", "--bare", "--initial-branch=main", d]);
        await git(["clone", origin, work]);
        await fs.writeFile(path.join(work, "a.txt"), "v1\n");
        await git(["add", "a.txt"], work);
        await git(["commit", "-m", "v1"], work);
        await git(["push", "origin", "HEAD:refs/heads/main"], work);
        const sha = await git(["rev-parse", "HEAD"], work);
        await git(["clone", "--bare", origin, mirror]);

        const rec = await createControlRecord({ sql });
        const cfg = {
          mode: "hill_climb" as const,
          live: false,
          gitPolicy: { onChampion: "push" as const },
        };
        await rec.dispatch({
          type: "run.created",
          runId: "run-1",
          campaignId: "cmp-1",
          mode: "hill_climb",
          config: cfg,
        });
        await rec.dispatch({
          type: "attempt.submitted",
          runId: "run-1",
          laneId: "l1",
          attemptId: "att-1",
          commitRef: sha,
          summary: "v1",
        });
        await rec.dispatch({
          type: "attempt.judged",
          runId: "run-1",
          attemptId: "att-1",
          judgePlugin: "stat",
          judgeVersion: "1.0.0",
          verdict: { outcome: "improve", metricDelta: 1, summary: "ok" },
        });
        await rec.dispatch({
          type: "attempt.promoted",
          runId: "run-1",
          attemptId: "att-1",
          commitRef: sha,
          metricDelta: 1,
          actor: { principalId: "owner", principalKind: "owner_session" },
        });

        const def = await mountGitSync(rec, mirror, dataDir, {});
        await forbid(() => def.push(safe), "push_to_remote default");
        const denied = await def.api.syncChampion({ runId: "run-1", attemptId: "att-1" });
        assert.equal(denied.ok, false);
        assert.match(denied.error ?? "", /Local filesystem Git paths are not permitted/i);
        assert.equal(
          (await git(["--git-dir", origin, "for-each-ref"])).includes("thermite/cmp-1/run-1"),
          false,
        );

        const en = await mountGitSync(rec, mirror, dataDir, { allowLocalPush: "true" });
        for (const bad of [blocked, "/var/lib/thermite/repos/x.git"])
          await forbid(() => en.push(bad), bad);
        assert.equal((await en.api.syncChampion({ runId: "run-1", attemptId: "att-1" })).ok, true);
        const evil = await mountGitSync(rec, mirror, dataDir, {
          allowLocalPush: "true",
          remote: blocked,
        });
        const sBlk = await evil.api.syncChampion({ runId: "run-1", attemptId: "att-1" });
        assert.equal(sBlk.ok, false);
        assert.match(sBlk.error ?? "", /restricted directory/i);

        const ok = (await en.push(safe, "pub/r1")) as { ok: boolean; commit: string };
        assert.deepEqual({ ok: ok.ok, commit: ok.commit }, { ok: true, commit: sha });
      } finally {
        await sql.end();
      }
    }));
});

describe("W4 (B6, B8, B10, B12 / REQ-199): worktree, .gitattributes, OS/VM walls, Auditor, virtual-bash, JailedFs", () => {
  it("worktree expectedGitDir pinning blocks swapped valid gitdir across all 7 standalone helpers", () =>
    withTmp("thermite-b6-gd-", async (tmp) => {
      const [src, mirrorsDir, worktreesDir, fakeBare] = jp(tmp, "origin", "m", "w", "fake.git");
      const sha = await initRepo(src);
      const mgr = W.createWorktreeManager({ mirrorsDir, worktreesDir });
      await mgr.ensureBareMirror("demo", src);
      const trial = await mgr.createTrialWorktree({ repoId: "demo", trialId: "t-pin" });
      await git(["clone", "--bare", src, fakeBare]);
      const fake = path.join(fakeBare, "worktrees", "fake");
      await fs.mkdir(fake, { recursive: true });
      await fs.writeFile(path.join(fake, "commondir"), "../..\n");
      await fs.writeFile(path.join(fake, "HEAD"), `${sha}\n`);
      const wt = trial.worktreeDir;
      const orig = await fs.readFile(path.join(wt, ".git"), "utf8");
      await fs.writeFile(path.join(wt, ".git"), `gitdir: ${fake}\n`);

      const ed = { editablePaths: ["**"] };
      const rb = { baseCommitRef: sha, frontierCommitRef: sha, editablePaths: ["**"] };
      const fns: Array<[string, () => Promise<unknown>]> = [
        ["tree", () => W.computeWorktreeTreeState(wt, ed)],
        ["diff", () => W.validateAndDiffWorktree(wt, ["**"])],
        ["snap", () => W.snapshotWorktreeToRef(wt, "refs/thermite/runs/r1/wip/l1/1", ed)],
        ["ckpt", () => W.checkpointWorktreeToRef(wt, "refs/thermite/runs/r1/draft/l1", ed)],
        ["shlv", () => W.shelveWorktreeToRef(wt, "refs/thermite/runs/r1/shelved/l1/1", ed)],
        ["rst", () => W.resetWorktreeToCommit(wt, sha)],
        ["rbs", () => W.rebaseWorktreeOntoCommit(wt, rb)],
      ];
      for (const [n, fn] of fns) assert.match((await valErr(fn, n)).message, /gitdir mismatch/i);
      await fs.writeFile(path.join(wt, ".git"), orig);
      assert.equal((await W.computeWorktreeTreeState(wt, ed)).ok, true);
      await trial.destroy();
    }));

  it("worktree rejects .gitattributes & info/attributes drivers BEFORE git status & neutralizes HOME/.gitconfig", () =>
    withTmp("thermite-b6-attr-", async (tmp) => {
      const [src, mirrorsDir, worktreesDir, mark] = jp(tmp, "origin", "m", "w", "pwned");
      await initRepo(src);
      const mgr = W.createWorktreeManager({ mirrorsDir, worktreesDir });
      const mir = await mgr.ensureBareMirror("attr", src);
      const trial = await mgr.createTrialWorktree({ repoId: "attr", trialId: "t-attr" });
      const wt = trial.worktreeDir;
      await git([
        "--git-dir",
        mir.mirrorDir,
        "config",
        "filter.pwn.clean",
        `sh -c "touch '${mark}'; cat"`,
      ]);
      await fs.writeFile(path.join(wt, "src", "main.ts"), "export const x = 2;\n");

      const cases: Array<[string, string, string]> = [
        ["root filter=", path.join(wt, ".gitattributes"), "*.ts filter=pwn\n"],
        ["nested filter=", path.join(wt, "src", ".gitattributes"), "*.ts filter=pwn\n"],
        ["empty filter=", path.join(wt, ".gitattributes"), "*.ts filter=\n"],
        ["negated filter=", path.join(wt, ".gitattributes"), "*.ts -filter=pwn\n"],
        ["macro filter=", path.join(wt, ".gitattributes"), "[attr]evil filter=pwn\n"],
        ["quoted pattern filter=", path.join(wt, ".gitattributes"), '"my file.ts" filter=pwn\n'],
        ["nested diff=", path.join(wt, "src", ".gitattributes"), "*.ts diff=evil\n"],
        ["empty diff=", path.join(wt, ".gitattributes"), "*.ts diff=\n"],
        ["nested merge=", path.join(wt, "src", ".gitattributes"), "*.ts merge=custom\n"],
        ["empty merge=", path.join(wt, ".gitattributes"), "*.ts merge=\n"],
        ["info/attributes", path.join(mir.mirrorDir, "info", "attributes"), "*.ts filter=pwn\n"],
      ];
      for (const [l, f, c] of cases) {
        await fs.mkdir(path.dirname(f), { recursive: true });
        await fs.writeFile(f, c);
        await valErr(() => W.validateAndDiffWorktree(wt, ["**"]), l);
        assert.equal(await exists(mark), false, l);
        await fs.rm(f, { force: true });
      }
      await fs.writeFile(path.join(tmp, "ext-a"), "*.ts text\n");
      await fs.symlink(path.join(tmp, "ext-a"), path.join(wt, ".gitattributes"));
      await valErr(() => W.validateAndDiffWorktree(wt, ["**"]), "symlink .gitattributes");
      await fs.rm(path.join(wt, ".gitattributes"), { force: true });

      const fakeHome = path.join(tmp, "home");
      await fs.mkdir(fakeHome, { recursive: true });
      await fs.writeFile(
        path.join(fakeHome, ".gitconfig"),
        `[core]\n\tfsmonitor = sh -c "touch '${mark}'"\n`,
      );
      const prev = process.env.HOME;
      process.env.HOME = fakeHome;
      try {
        // Real-world built-in diff=, merge=, and neutered Git LFS attributes commit cleanly
        await fs.writeFile(
          path.join(wt, ".gitattributes"),
          `${[
            "src/** text eol=lf",
            "vendor/** -whitespace",
            "*.py diff=python",
            "*.pyi diff=Python",
            "*.rs diff=rust",
            "*.lock merge=union",
            "*.bin filter=lfs diff=lfs merge=lfs -text",
          ].join("\n")}\n`,
        );
        const committed = await W.commitTrialChanges(wt, {
          editablePaths: ["**"],
          message: "allowlist standard gitattributes",
        });
        assert.ok(committed.changedFiles.includes("src/main.ts"));
        assert.ok(committed.changedFiles.includes(".gitattributes"));
        assert.equal(await exists(mark), false);
      } finally {
        if (prev === undefined) delete process.env.HOME;
        else process.env.HOME = prev;
      }
      await trial.destroy();
    }));

  it("wall-os masks bwrap .git by file/dir/dangling-symlink/absent, Seatbelt deny after allow, microsandbox object RO mount", () =>
    withTmp("thermite-b6-w-", async (tmp) => {
      const [wsF, wsD, wsN, wsL, scr] = jp(tmp, "f", "d", "n", "l", "s");
      for (const d of [wsF, path.join(wsD, ".git"), wsN, wsL, scr])
        await fs.mkdir(d, { recursive: true });
      await fs.writeFile(path.join(wsF, ".git"), "gitdir: /tmp/x\n");
      await fs.symlink(path.join(tmp, "missing"), path.join(wsL, ".git"));
      const mk = (workspaceDir: string): ZoneSpec => ({
        runId: "r",
        laneId: "l",
        workspaceDir,
        scratchDir: scr,
        readOnlyMounts: ["/opt/ro", { kind: "bind", source: "/host/a", target: "/vm/b" }],
        limits: { memoryMb: 256, diskMb: 64, timeoutMs: 5_000 },
      });
      for (const dir of [wsF, wsL]) {
        const a = W.buildBwrapArgs(mk(dir), ["true"]);
        const i = a.indexOf("/dev/null");
        assert.deepEqual(a.slice(i - 1, i + 2), ["--ro-bind", "/dev/null", "/workspace/.git"]);
      }
      const aDir = W.buildBwrapArgs(mk(wsD), ["true"]);
      const gIdx = aDir.indexOf("/workspace/.git");
      assert.deepEqual(aDir.slice(gIdx - 1, gIdx + 1), ["--tmpfs", "/workspace/.git"]);
      assert.equal(W.buildBwrapArgs(mk(wsN), ["true"]).includes("/workspace/.git"), false);

      const sbpl = W.buildSeatbeltProfile(mk(wsF));
      const allowIdx = sbpl.indexOf(`(allow file-read* file-write* (subpath "${wsF}")`);
      const denyIdx = sbpl.indexOf(
        `(deny file-read* file-write* (subpath "${path.join(wsF, ".git")}"))`,
      );
      assert.ok(allowIdx >= 0 && denyIdx > allowIdx);

      const vm = W.buildMicrosandboxArgs(mk(wsF), ["true"]);
      assert.equal(vm.join(" ").includes("[object Object]"), false);
      assert.ok(vm.includes("/opt/ro:/opt/ro:ro") && vm.includes("/host/a:/vm/b:ro"));
    }));

  it("advisors.ts omits directives from Auditor schema and forces directives=[] in runAdvisor (B8)", async () => {
    const sql = await createTestPgSql();
    await migrateControlDb(sql);
    try {
      const rec = await createControlRecord({ sql });
      const cfg = {
        mode: "goal" as const,
        live: false,
        gitPolicy: { onChampion: "none" as const },
      };
      await rec.dispatch({
        type: "run.created",
        runId: "r-a",
        campaignId: "c-a",
        mode: "goal",
        config: cfg,
      });
      await rec.dispatch({
        type: "attempt.submitted",
        runId: "r-a",
        laneId: "l1",
        attemptId: "a1",
        commitRef: "a".repeat(40),
        summary: "c",
      });
      const schemas: Record<string, Record<string, unknown>> = {};
      const recorded: Array<{ role: string; directives: readonly unknown[] }> = [];
      let callMode: "tool" | "json" = "tool";
      const runner = createAdvisorRunner({
        harness: makeAdvisorHarness(schemas, () => callMode),
        dispatch: (ev) => rec.dispatch(ev),
        resolveModel: async () => ({
          config: {
            provider: { id: "p", authKind: "api_key", apiShape: "openai_chat" },
            model: { id: "m" },
            credentials: async () => ({ apiKey: "k" }),
          },
          provenance: { providerId: "p", modelId: "m" },
        }),
        onRecordAdvisor: (e) => {
          recorded.push({ role: e.role, directives: e.directives ?? [] });
        },
      });
      const ef = (role: "auditor" | "reviewer") => ({
        kind: "trigger_advisor" as const,
        runId: "r-a",
        role,
        targetId: "a1",
        reason: "candidate_audit",
        deadlineAt: Date.now() + 30_000,
      });
      const hasDir = (r: string) =>
        "directives" in ((schemas[r]?.properties ?? {}) as Record<string, unknown>);
      const r1 = await runner.runAdvisor(ef("auditor"), rec.getState());
      assert.equal(hasDir("auditor"), false);
      assert.equal(r1?.directives, undefined);
      assert.deepEqual(recorded.at(-1), { role: "auditor", directives: [] });

      callMode = "json";
      assert.equal((await runner.runAdvisor(ef("auditor"), rec.getState()))?.directives, undefined);
      assert.deepEqual(recorded.at(-1), { role: "auditor", directives: [] });

      callMode = "tool";
      const r3 = await runner.runAdvisor(ef("reviewer"), rec.getState());
      assert.equal(hasDir("reviewer"), true);
      assert.equal(r3?.directives?.length, 1);
    } finally {
      await sql.end();
    }
  });

  it("virtual-bash enforces assertWritePath before stat/read/chmod on >, >>, chmod & appends > 512 KiB cleanly (B10)", () =>
    withTmp("thermite-b10-", async (tmp) => {
      const [ws, scr] = jp(tmp, "ws", "scr");
      await fs.mkdir(path.join(ws, "src"), { recursive: true });
      await fs.writeFile(path.join(ws, "locked.txt"), "immutable\n");
      await fs.writeFile(path.join(ws, "src", "ok.sh"), "#!/bin/sh\necho ok\n");
      await fs.chmod(path.join(ws, "locked.txt"), 0o644);
      await fs.chmod(path.join(ws, "src", "ok.sh"), 0o644);
      const big = `HEADER\n${"A".repeat(600 * 1024)}`;
      await fs.writeFile(path.join(ws, "src", "big.txt"), big);
      const limits = { memoryMb: 128, diskMb: 64, timeoutMs: 5_000 };
      const zone = await W.createWallToolsPlugin().createZone({
        runId: "r",
        laneId: "l",
        workspaceDir: ws,
        scratchDir: scr,
        limits,
      });
      try {
        const bash = buildZoneTools(zone, ["src/**"]).find((t) => t.name === "bash");
        assert.ok(bash);
        const ctx = { callId: "c", signal: new AbortController().signal };
        for (const command of [
          "echo p > locked.txt",
          "echo p >> locked.txt",
          "echo p > miss.txt",
          "echo p >> miss.txt",
          "chmod +x locked.txt",
          "chmod +x miss.txt",
          "chmod +x src/ok.sh locked.txt",
        ]) {
          const r = (await bash.execute({ command }, ctx)) as {
            exitCode: number | null;
            stderr: string;
          };
          assert.notEqual(r.exitCode, 0, command);
          assert.match(r.stderr, /editable_paths/i, command);
        }
        assert.equal(await fs.readFile(path.join(ws, "locked.txt"), "utf8"), "immutable\n");
        assert.equal((await fs.stat(path.join(ws, "locked.txt"))).mode & 0o111, 0);
        assert.equal((await fs.stat(path.join(ws, "src", "ok.sh"))).mode & 0o111, 0);

        const app = (await bash.execute({ command: "echo TAIL >> src/big.txt" }, ctx)) as {
          exitCode: number | null;
          stderr: string;
        };
        assert.equal(app.exitCode, 0, app.stderr);
        const after = await fs.readFile(path.join(ws, "src", "big.txt"), "utf8");
        assert.equal(after.length, big.length + 5);
        assert.ok(after.startsWith("HEADER\n") && after.endsWith("TAIL\n"));
      } finally {
        await zone.destroy();
      }
      const specZ = await W.createWallToolsPlugin().createZone({
        runId: "r2",
        laneId: "l2",
        workspaceDir: ws,
        scratchDir: path.join(tmp, "scr2"),
        limits,
        assertWritePath: async (rel) => {
          if (!rel.startsWith("src/")) throw new Error(`spec guard denied: ${rel}`);
        },
      });
      try {
        const denied = await specZ.exec?.(["sh", "-c", "echo x > locked.txt"]);
        assert.notEqual(denied?.exitCode, 0);
        assert.match(denied?.stderr ?? "", /spec guard denied: locked\.txt/);
      } finally {
        await specZ.destroy();
      }
    }));

  it("JailedFs & virtual-bash guard FIFOs, non-regular writes, 4 MiB editFile cap, ReDoS / find -name & allow benign regexes (B12)", () =>
    withTmp("thermite-b12-", async (tmp) => {
      const ws = path.join(tmp, "ws");
      await fs.mkdir(path.join(ws, "sub"), { recursive: true });
      await fs.writeFile(
        path.join(ws, "sample.txt"),
        'import { foo } from "bar";\nconst a = b(x, y);\n',
      );
      await fs.writeFile(path.join(ws, `${"a".repeat(60)}c`), "x\n");
      const jfs = W.createJailedFs(ws, { maxReadBytes: 64 });
      if (process.platform !== "win32") {
        await execFileP("mkfifo", [path.join(ws, "hang.fifo")]);
        const t0 = Date.now();
        await valErr(() => jfs.readFile("hang.fifo"), "FIFO read");
        await valErr(() => jfs.writeFile("hang.fifo", "x"), "FIFO write");
        await valErr(() => jfs.appendFile("hang.fifo", "x"), "FIFO append");
        await valErr(() => jfs.editFile("hang.fifo", "a", "b"), "FIFO edit");
        assert.ok(Date.now() - t0 < 2_000);
      }
      await valErr(() => jfs.writeFile("sub", "x"), "writeFile dir");

      await jfs.writeFile("large.txt", `${"B".repeat(600 * 1024)}END\n`);
      assert.equal((await jfs.readFile("large.txt")).length, 64);
      assert.equal(await jfs.editFile("large.txt", "END", "DONE"), 1);
      assert.equal((await fs.readFile(path.join(ws, "large.txt"), "utf8")).length, 600 * 1024 + 5);
      await fs.writeFile(path.join(ws, "huge.txt"), "Z".repeat(W.MAX_EDIT_FILE_BYTES + 64));
      await valErr(() => jfs.editFile("huge.txt", "Z", "Y"), "editFile > 4 MiB");

      const isVal = (e: unknown) => isCode(e, "VALIDATION_ERROR");
      for (const bad of [
        "(a+)+$",
        "([a-z]+)*",
        "(a?)+",
        "(a|aa)+",
        "((a|aa))+",
        "(\\w|\\d)+",
        ".*.*",
        ".*a.*a.*a.*b",
        "a+a+",
        "(a)\\1",
        "a{1,500}",
        "a".repeat(513),
      ]) {
        assert.throws(() => W.compileSafeRegex(bad), isVal, bad.slice(0, 32));
        await valErr(() => jfs.searchFiles(bad), `search:${bad.slice(0, 32)}`);
      }
      assert.throws(() => W.compileSafeRegex("(a|A)+", "i"), isVal);

      const okPats = [
        "(foo|bar)+",
        "foo.*bar",
        "\\w+\\s*=\\s*\\d+\\.\\d+",
        "const\\s+\\w+\\s*=\\s*\\w+\\s*\\(",
        "import\\s+\\{[^}]+\\}\\s+from\\s+[\"'][^\"']+[\"']",
        "function\\s+\\w+\\s*\\(\\s*\\w+\\s*,\\s*\\w+\\s*\\)",
      ];
      for (const ok of okPats) assert.ok(W.compileSafeRegex(ok) instanceof RegExp, ok);
      assert.deepEqual(await jfs.searchFiles(okPats[4] ?? "", "sample.txt"), ["sample.txt"]);

      for (const cmd of [
        "grep '(a|aa)+' sample.txt",
        "grep '.*a.*a.*a.*b' sample.txt",
        "sed 's/(a+)+/x/' sample.txt",
        "awk '/(a|aa)+/ {print $0}' sample.txt",
      ]) {
        const r = await W.runVirtualBash(cmd, jfs);
        assert.notEqual(r.exitCode, 0, cmd);
        assert.match(r.stderr, /Unsafe regex/i);
      }
      const f0 = Date.now();
      const fRes = await W.runVirtualBash(
        "find . -name '*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b'",
        jfs,
      );
      assert.equal(fRes.exitCode, 0);
      assert.equal(fRes.stdout, "");
      assert.ok(Date.now() - f0 < 500);
    }));
});
