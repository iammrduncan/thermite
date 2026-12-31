import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { ThermiteError } from "@thermite/core/errors";
import type { WallPlugin, WallSelfTestTargets, ZoneSpec } from "@thermite/core/plugin";
import { buildZoneTools } from "../src/engine/scheduler.ts";
import {
  assertPublicUrl,
  buildBwrapArgs,
  buildMicrosandboxArgs,
  buildSeatbeltArgs,
  buildSeatbeltProfile,
  checkpointWorktreeToRef,
  commitTrialChanges,
  createEgressAllowlistProxy,
  createJailedFs,
  createSsrfSafeFetch,
  createWallMicrosandboxPlugin,
  createWallOsPlugin,
  createWallToolsPlugin,
  createWorktreeManager,
  isInsideRoot,
  jailPath,
  matchesEditablePaths,
  probeMicrosandboxHost,
  runOrphanKillProbe,
  runVirtualBash,
  selectWallPlugin,
  spawnWallProcessGroup,
  validateAndDiffWorktree,
  type WallExecRunner,
} from "../src/walls/index.ts";

const execFileP = promisify(execFile);
const ip4 = (...octets: number[]) => octets.join(".");
const DOC_PUBLIC_IP = "203.0.113.10";

const assertPidDeadEsrch = async (pid: number): Promise<void> => {
  try {
    process.kill(pid, 0);
  } catch (err) {
    assert.ok(err instanceof Error && "code" in err && err.code === "ESRCH", String(err));
    return;
  }
  const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  if (/\)\s+[ZX]\s/.test(stat)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Process exited between checks.
  }
  assert.fail(
    `Expected grandchild PID ${pid} to be dead (ESRCH or Z/X), got stat="${stat.trim()}"`,
  );
};

async function initSampleGitRepo(dir: string): Promise<string> {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@local",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@local",
  };
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.mkdir(path.join(dir, "docs"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  await fs.writeFile(path.join(dir, "docs", "guide.md"), "# Guide\n", "utf8");
  await execFileP("git", ["init", "-b", "main"], { cwd: dir, env: gitEnv });
  await execFileP("git", ["add", "-A"], { cwd: dir, env: gitEnv });
  await execFileP("git", ["commit", "-m", "initial"], { cwd: dir, env: gitEnv });
  return (await execFileP("git", ["rev-parse", "HEAD"], { cwd: dir, env: gitEnv })).stdout.trim();
}

async function makeSelfTestTargets(base: string): Promise<WallSelfTestTargets> {
  const secretFile = path.join(base, "secret.key");
  const stateDir = path.join(base, "state");
  const siblingDir = path.join(base, "sibling");
  await fs.mkdir(stateDir, { recursive: true });
  await fs.mkdir(siblingDir, { recursive: true });
  await fs.writeFile(secretFile, "TOP_SECRET_VALUE", "utf8");
  await fs.writeFile(path.join(siblingDir, "other.txt"), "sibling-data", "utf8");
  return { secretFile, stateDir, siblingDir, blockedTcp: [{ host: "127.0.0.1", port: 5432 }] };
}

test("jailPath, createJailedFs, spawnWallProcessGroup, and runOrphanKillProbe enforce confinement and clean -pgid kills", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-jail-test-"));
  const ws = path.join(base, "ws");
  const outside = path.join(base, "outside");
  await fs.mkdir(path.join(ws, ".git"), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(ws, ".git", "config"), "git-internal", "utf8");
  await fs.writeFile(path.join(outside, "secret.txt"), "SECRET", "utf8");
  await fs.symlink(path.join(outside, "secret.txt"), path.join(ws, "evil-file"));
  await fs.symlink(outside, path.join(ws, "evil-dir"));
  await fs.symlink(path.join(outside, "dangling.txt"), path.join(ws, "dangling"));

  try {
    assert.equal(isInsideRoot(ws, path.join(ws, "a/b.ts")), true);
    assert.equal(isInsideRoot(ws, `${ws}-other/file.ts`), false);
    assert.equal(isInsideRoot(ws, outside), false);

    const jfs = createJailedFs(ws, { maxReadBytes: 64 });
    await jfs.writeFile("src/main.ts", "line0\nline1\nline2\nfoo bar foo\n");
    assert.equal(await jfs.readFile("src/main.ts", { offset: 1, limit: 2 }), "line1\nline2");
    assert.equal(await jfs.editFile("src/main.ts", "foo", "baz", true), 2);
    assert.match(await jfs.readFile("src/main.ts"), /baz bar baz/);
    assert.deepEqual(await jfs.listFiles(), ["src/main.ts"]); // ignores .git and symlinks
    assert.deepEqual(await jfs.searchFiles("baz"), ["src/main.ts"]);

    // Byte cap enforced on readFile
    await jfs.writeFile("big.txt", "X".repeat(200));
    assert.equal((await jfs.readFile("big.txt")).length, 64);
    assert.equal((await jfs.readFile("big.txt", { maxBytes: 12 })).length, 12);

    // Confinement blocks null byte, .., absolute escape, symlink escape, parent symlink escape, dangling symlink
    await assert.rejects(() => jailPath(ws, "bad\0path"), /null byte/i);
    await assert.rejects(() => jfs.readFile("../outside/secret.txt"), /escapes/i);
    await assert.rejects(() => jfs.readFile(path.join(outside, "secret.txt")), /escapes/i);
    await assert.rejects(() => jfs.readFile("evil-file"), /symlink escapes/i);
    await assert.rejects(() => jfs.writeFile("evil-dir/pwn.txt", "x"), /symlink escapes/i);
    await assert.rejects(() => jfs.writeFile("dangling", "x"), /dangling symlink/i);
    assert.equal(
      await fs.access(path.join(outside, "dangling.txt")).then(
        () => true,
        () => false,
      ),
      false,
    );

    // -pgid AbortSignal cancel + real grandchild orphan kill probe
    const ac = new AbortController();
    const pidFile = path.join(base, "cancel-gc.pid");
    const cancelRes = await spawnWallProcessGroup(
      [
        "sh",
        "-c",
        'trap ":" TERM; sleep 30 >/dev/null 2>&1 & echo $! > "$1"; echo GO; wait; wait',
        "_",
        pidFile,
      ],
      {
        cwd: base,
        signal: ac.signal,
        killGraceMs: 100,
        onChunk: (c) => {
          if (c.stream === "stdout" && c.data.includes("GO")) ac.abort();
        },
      },
    );
    assert.equal(cancelRes.cancelled, true);
    assert.equal(cancelRes.killedFor, "cancelled");
    await assertPidDeadEsrch(Number((await fs.readFile(pidFile, "utf8")).trim()));

    assert.equal(await runOrphanKillProbe(path.join(base, "orphan-scratch")), "killed");
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("bare-Git mirror + per-trial git worktree enforces editable_paths, blocks .git/.thermite/symlinks, commits & tears down", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wt-test-"));
  const srcRepo = path.join(base, "origin-repo");
  const mirrorsDir = path.join(base, "mirrors");
  const worktreesDir = path.join(base, "worktrees");
  const outsideSecret = path.join(base, "outside-secret.txt");
  await fs.writeFile(outsideSecret, "DO_NOT_LEAK", "utf8");

  try {
    const initialCommit = await initSampleGitRepo(srcRepo);

    // Direct editable_paths matcher checks
    assert.equal(matchesEditablePaths("src/app.ts", ["src/**"]), true);
    assert.equal(matchesEditablePaths("src/nested/x.ts", ["src/**/*.ts"]), true);
    assert.equal(matchesEditablePaths("src/a.ts", ["src/?.ts"]), true);
    assert.equal(matchesEditablePaths("src/ab.ts", ["src/?.ts"]), false);
    assert.equal(matchesEditablePaths("src/deep/file.ts", ["src"]), true);
    assert.equal(matchesEditablePaths("docs/guide.md", ["src/**"]), false);
    // ALWAYS reject .git, .thermite, and .. even under ["**"]
    assert.equal(matchesEditablePaths(".git", ["**"]), false);
    assert.equal(matchesEditablePaths(".git/config", ["**"]), false);
    assert.equal(matchesEditablePaths(".thermite", ["**"]), false);
    assert.equal(matchesEditablePaths(".thermite/policy.json", ["**"]), false);
    assert.equal(matchesEditablePaths("sub/.git/hooks/pre-commit", ["**"]), false);
    assert.equal(matchesEditablePaths("src/../etc/passwd", ["**"]), false);

    const mgr = createWorktreeManager({ mirrorsDir, worktreesDir });
    const mirror = await mgr.ensureBareMirror("demo-repo", srcRepo);
    assert.ok(mirror.mirrorDir.endsWith("demo-repo.git"));

    // Push a second commit to origin and verify ensureBareMirror fetches it cleanly
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@local",
    };
    await fs.writeFile(path.join(srcRepo, "src", "app.ts"), "export const v = 2;\n", "utf8");
    await execFileP("git", ["commit", "-am", "v2"], { cwd: srcRepo, env: gitEnv });
    const v2Commit = (
      await execFileP("git", ["rev-parse", "HEAD"], { cwd: srcRepo })
    ).stdout.trim();
    assert.notEqual(v2Commit, initialCommit);
    await mgr.ensureBareMirror("demo-repo", srcRepo);

    const trial = await mgr.createTrialWorktree({
      repoId: "demo-repo",
      trialId: "trial-1",
      ref: "main",
    });
    assert.equal(trial.baseCommit, v2Commit);

    // 1. Out-of-scope file violates editable_paths
    await fs.writeFile(path.join(trial.worktreeDir, "docs", "guide.md"), "# Mutated\n", "utf8");
    await assert.rejects(
      () => validateAndDiffWorktree(trial.worktreeDir, ["src/**"]),
      (err: unknown) => err instanceof ThermiteError && err.code === "VALIDATION_ERROR",
    );
    await fs.writeFile(path.join(trial.worktreeDir, "docs", "guide.md"), "# Guide\n", "utf8");

    // 2. .thermite/** and .git/** (case-insensitively) are blocked in both worktree & wall-tools jail,
    // and host git never executes fsmonitor or accepts a tampered .git pointer
    assert.equal(matchesEditablePaths(".GIT/config", ["**"]), false);
    assert.equal(matchesEditablePaths(".Thermite/tamper.json", ["**"]), false);
    const toolsZone = await createWallToolsPlugin().createZone({
      runId: "r-git-jail",
      laneId: "l-1",
      workspaceDir: trial.worktreeDir,
      scratchDir: path.join(base, "git-jail-scratch"),
      limits: { memoryMb: 128, diskMb: 64, timeoutMs: 5_000 },
    });
    try {
      for (const bad of [".git", ".GIT", ".thermite/x", ".Thermite/x"]) {
        await assert.rejects(() => toolsZone.readFile(bad));
        await assert.rejects(() => toolsZone.writeFile(bad, "pwn"));
      }
      assert.notEqual((await toolsZone.exec(["sh", "-c", "cat .git"])).exitCode, 0);
      assert.notEqual((await toolsZone.exec(["sh", "-c", "echo pwn > .git"])).exitCode, 0);
      await fs.symlink(".git", path.join(trial.worktreeDir, "meta-link"));
      await assert.rejects(() => toolsZone.readFile("meta-link"));
      await fs.rm(path.join(trial.worktreeDir, "meta-link"), { force: true });
    } finally {
      await toolsZone.destroy();
    }

    // Tampered .git pointer + malicious fsmonitor config MUST be rejected without executing shell
    const pwnMarker = path.join(base, "fsmonitor-pwned");
    const origGitPtr = await fs.readFile(path.join(trial.worktreeDir, ".git"), "utf8");
    const evilGitDir = path.join(trial.worktreeDir, "evilgit");
    await fs.mkdir(evilGitDir, { recursive: true });
    await fs.writeFile(
      path.join(evilGitDir, "config"),
      `[core]\n\tfsmonitor = sh -c "touch '${pwnMarker}'"\n`,
      "utf8",
    );
    await fs.writeFile(path.join(trial.worktreeDir, ".git"), "gitdir: ./evilgit\n", "utf8");
    await assert.rejects(
      () => validateAndDiffWorktree(trial.worktreeDir, ["src/**"]),
      (err: unknown) => err instanceof ThermiteError && err.code === "VALIDATION_ERROR",
    );
    assert.equal(
      await fs.access(pwnMarker).then(
        () => true,
        () => false,
      ),
      false,
    );
    await fs.writeFile(path.join(trial.worktreeDir, ".git"), origGitPtr, "utf8");
    await fs.rm(evilGitDir, { recursive: true, force: true });

    // Even if bare mirror config sets core.fsmonitor & diff.external, hardened host git prevents execution
    await execFileP("git", [
      "--git-dir",
      mirror.mirrorDir,
      "config",
      "core.fsmonitor",
      `sh -c "touch '${pwnMarker}'"`,
    ]);
    await execFileP("git", [
      "--git-dir",
      mirror.mirrorDir,
      "config",
      "diff.external",
      `sh -c "touch '${pwnMarker}'"`,
    ]);
    await fs.writeFile(
      path.join(trial.worktreeDir, "src", "app.ts"),
      "export const v = 25;\n",
      "utf8",
    );
    const safeDiff = await validateAndDiffWorktree(trial.worktreeDir, ["src/**"]);
    assert.match(safeDiff.patch, /export const v = 25/);
    assert.equal(
      await fs.access(pwnMarker).then(
        () => true,
        () => false,
      ),
      false,
    );
    await execFileP("git", ["--git-dir", mirror.mirrorDir, "config", "--unset", "core.fsmonitor"]);
    await execFileP("git", ["--git-dir", mirror.mirrorDir, "config", "--unset", "diff.external"]);
    await fs.writeFile(
      path.join(trial.worktreeDir, "src", "app.ts"),
      "export const v = 2;\n",
      "utf8",
    );

    await fs.mkdir(path.join(trial.worktreeDir, ".thermite"), { recursive: true });
    await fs.writeFile(path.join(trial.worktreeDir, ".thermite", "tamper.json"), "{}", "utf8");
    await assert.rejects(
      () => validateAndDiffWorktree(trial.worktreeDir, ["**"]),
      (err: unknown) => err instanceof ThermiteError && err.code === "VALIDATION_ERROR",
    );
    await fs.rm(path.join(trial.worktreeDir, ".thermite"), { recursive: true, force: true });

    // 3. Symlink escaping worktree is blocked even when editable_paths is ["**"]
    await fs.symlink(outsideSecret, path.join(trial.worktreeDir, "src", "leak-link.ts"));
    await assert.rejects(
      () => validateAndDiffWorktree(trial.worktreeDir, ["**"]),
      (err: unknown) =>
        err instanceof ThermiteError &&
        err.code === "VALIDATION_ERROR" &&
        /symlink escapes/i.test(err.message),
    );
    await fs.rm(path.join(trial.worktreeDir, "src", "leak-link.ts"), { force: true });

    // 4. Allowed edit + new file -> validate, diff, commit, and clean destroy
    await fs.writeFile(
      path.join(trial.worktreeDir, "src", "app.ts"),
      "export const v = 3;\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(trial.worktreeDir, "src", "helper.ts"),
      "export const h = true;\n",
      "utf8",
    );
    const committed = await commitTrialChanges(trial.worktreeDir, {
      editablePaths: ["src/**"],
      message: "trial-1 improvement",
    });
    assert.deepEqual(committed.changedFiles, ["src/app.ts", "src/helper.ts"]);
    assert.match(committed.patch, /export const v = 3/);
    assert.match(committed.patch, /export const h = true/);
    assert.notEqual(committed.commitRef, v2Commit);

    await trial.destroy();
    assert.equal(
      await fs.access(trial.worktreeDir).then(
        () => true,
        () => false,
      ),
      false,
    );
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("SSRF filter blocks private/loopback/metadata/IPv6-mapped/non-http/DNS-rebinding/redirect targets and permits safe public URLs", async () => {
  const blockedUrls = [
    "http://127.0.0.1:8800/",
    `http://${ip4(127, 0, 0, 2)}/`,
    "http://[::1]:8080/",
    "http://localhost/admin",
    "http://sub.localhost/api",
    `http://${ip4(10, 0, 0, 1)}/`,
    `http://${ip4(172, 16, 0, 1)}/`,
    `http://${ip4(192, 168, 1, 1)}/`,
    `http://${ip4(169, 254, 169, 254)}/latest/meta-data/`,
    `http://${ip4(100, 64, 0, 1)}/`,
    "http://0.0.0.0/",
    "http://[::]/",
    "http://[fc00::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
    `http://[::ffff:${ip4(169, 254, 169, 254)}]/`,
    "http://[::ffff:7f00:1]/",
    "http://[::ffff:0:127.0.0.1]/",
    "http://[2002:7f00:1::1]/",
    "http://[fec0::1]/",
    "http://[100::1]/",
    `http://${ip4(198, 18, 0, 1)}/`,
    "file:///etc/passwd",
    "data:text/plain,hello",
    "ftp://example.com/file",
  ];

  const resolvePublic = async () => [DOC_PUBLIC_IP];
  for (const url of blockedUrls) {
    await assert.rejects(
      () => assertPublicUrl(url, resolvePublic),
      (err: unknown) => err instanceof ThermiteError && err.code === "FORBIDDEN",
      `expected SSRF block for ${url}`,
    );
  }

  // DNS rebinding: hostname returns public + private IP -> MUST fail
  await assert.rejects(
    () =>
      assertPublicUrl("https://rebind.example.com/", async () => [DOC_PUBLIC_IP, ip4(10, 0, 0, 5)]),
    (err: unknown) => err instanceof ThermiteError && err.code === "FORBIDDEN",
  );

  // Redirect from safe public host -> cloud metadata IP -> MUST fail & cancel redirect response body
  const metadataUrl = `http://${ip4(169, 254, 169, 254)}/latest/meta-data/`;
  let redirectBodyCancelled = false;
  const redirectFetch = createSsrfSafeFetch({
    resolveHost: resolvePublic,
    baseFetch: async (input) => {
      if (String(input).includes("/bounce")) {
        const body = new ReadableStream({
          cancel() {
            redirectBodyCancelled = true;
          },
        });
        return new Response(body, { status: 302, headers: { location: metadataUrl } });
      }
      return new Response("ok-public", { status: 200 });
    },
  });
  await assert.rejects(
    () => redirectFetch("https://public.example.com/bounce"),
    (err: unknown) => err instanceof ThermiteError && err.code === "FORBIDDEN",
  );
  assert.equal(redirectBodyCancelled, true);

  // Safe public target permitted through mock fetch
  const okRes = await redirectFetch("https://public.example.com/data");
  assert.equal(okRes.status, 200);
  assert.equal(await okRes.text(), "ok-public");
});

test("virtual bash executes Unix pipelines, builtins, confined redirects, rejects escapes/host binaries (127), and enforces fuel limits", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-vbash-test-"));
  const ws = path.join(base, "ws");
  const secret = path.join(base, "secret.txt");
  await fs.mkdir(path.join(ws, "sub"), { recursive: true });
  await fs.writeFile(secret, "SECRET_OUTSIDE", "utf8");
  await fs.writeFile(
    path.join(ws, "data.txt"),
    "apple:10\nbanana:2\napple:10\ncherry:5\nAPRICOT:1\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(ws, "sub", "items.json"),
    JSON.stringify({ meta: { ver: 2 }, items: [{ n: "a" }, { n: "b" }] }),
    "utf8",
  );
  await fs.writeFile(path.join(ws, ".hidden"), "secret-dot", "utf8");

  try {
    const jfs = createJailedFs(ws);

    // Pipeline: cat | grep -i | awk | sort | uniq -c
    const pipeRes = await runVirtualBash(
      "cat data.txt | grep -i '^a' | awk -F: '{print $1}' | sort | uniq -c",
      jfs,
    );
    assert.equal(pipeRes.exitCode, 0, pipeRes.stderr);
    assert.equal(pipeRes.stdout, "2 apple\n1 APRICOT\n");

    // sed, head, tail, wc, cut, tr, find, ls, jq, pwd, basename, dirname, printf, test/[
    assert.equal(
      (await runVirtualBash("sed 's/apple/pear/g' data.txt | head -n 2", jfs)).stdout,
      "pear:10\nbanana:2\n",
    );
    assert.equal(
      (await runVirtualBash("sed -n '2,3p' data.txt | tail -n 1", jfs)).stdout,
      "apple:10\n",
    );
    assert.equal((await runVirtualBash("wc -l data.txt", jfs)).stdout, "5\n");
    assert.equal(
      (await runVirtualBash("cut -d: -f2 data.txt | sort -n | head -n 1", jfs)).stdout,
      "1\n",
    );
    assert.equal(
      (await runVirtualBash("echo hello123 | tr a-z A-Z | tr -d 0-9", jfs)).stdout,
      "HELLO\n",
    );
    assert.equal(
      (await runVirtualBash("find . -name '*.json' -type f -maxdepth 2", jfs)).stdout,
      "sub/items.json\n",
    );
    assert.match((await runVirtualBash("ls -a", jfs)).stdout, /\.hidden/);
    assert.equal((await runVirtualBash("jq -r '.items[].n' sub/items.json", jfs)).stdout, "a\nb\n");
    assert.equal((await runVirtualBash("jq '.meta.ver' sub/items.json", jfs)).stdout, "2\n");
    assert.equal((await runVirtualBash("jq '.items | length' sub/items.json", jfs)).stdout, "2\n");
    assert.equal(
      (await runVirtualBash("jq 'keys' sub/items.json", jfs)).stdout,
      '["items","meta"]\n',
    );
    assert.equal(
      (await runVirtualBash("pwd; basename /a/b/c.ts .ts; dirname /a/b/c.ts", jfs)).stdout,
      "/workspace\nc\n/a/b\n",
    );
    assert.equal((await runVirtualBash("printf '%s=%d\\n' count 42", jfs)).stdout, "count=42\n");

    // Quotes, $VAR/${VAR}, && / || / ;, test / [, confined > and >>
    const ctrl = await runVirtualBash(
      `X=ok; echo '$X' "$X" "${"$"}{X}" > out.txt && [ -f out.txt ] && echo appended >> out.txt || echo bad`,
      jfs,
    );
    assert.equal(ctrl.exitCode, 0, ctrl.stderr);
    assert.equal(await jfs.readFile("out.txt"), "$X ok ok\nappended\n");

    // Prototype-free env: $toString / $constructor / $__proto__ MUST expand to empty string
    assert.equal(
      (await runVirtualBash("echo $toString:$constructor:$__proto__", jfs)).stdout,
      "::\n",
    );

    // Reject path traversal & outside redirect
    const escRead = await runVirtualBash("cat ../secret.txt", jfs);
    assert.notEqual(escRead.exitCode, 0);
    assert.equal(escRead.stdout, "");
    const escWrite = await runVirtualBash(`echo pwn > ${path.join(base, "pwn.txt")}`, jfs);
    assert.notEqual(escWrite.exitCode, 0);
    assert.equal(
      await fs.access(path.join(base, "pwn.txt")).then(
        () => true,
        () => false,
      ),
      false,
    );

    // Reject host OS binaries with exitCode 127 (zero spawn)
    for (const hostCmd of [
      "uname -a",
      "/bin/sh -c true",
      "curl http://example.com",
      "python3 -c 1",
    ]) {
      const r = await runVirtualBash(hostCmd, jfs);
      assert.equal(r.exitCode, 127, `expected 127 for ${hostCmd}`);
      assert.match(r.stderr, /command not found in virtual bash/);
    }

    // Fuel limits: maxSteps & maxOutputBytes
    const stepLim = await runVirtualBash("true; true; true; true", jfs, { maxSteps: 2 });
    assert.equal(stepLim.exitCode, 124);
    assert.equal(stepLim.killedFor, "timeout");
    const byteLim = await runVirtualBash("cat data.txt", jfs, { maxOutputBytes: 10 });
    assert.equal(byteLim.exitCode, 125);
    assert.equal(byteLim.killedFor, "memory");
    assert.ok(Buffer.byteLength(byteLim.stdout, "utf8") <= 10);

    // Custom VirtualBashAdapter hook
    const adapted = await runVirtualBash("custom-cmd", jfs, {
      adapter: async (script) => ({
        exitCode: 0,
        signal: null,
        stdout: `wasm:${script}\n`,
        stderr: "",
      }),
    });
    assert.equal(adapted.stdout, "wasm:custom-cmd\n");
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("wall-tools passes active selfTest, enforces symlink escape refusal, and fails closed on simulated leaks", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wtools-test-"));
  try {
    const targets = await makeSelfTestTargets(base);
    const wall = createWallToolsPlugin({ resolveHost: async () => [DOC_PUBLIC_IP] });
    assert.equal(wall.id, "wall-tools");
    assert.deepEqual(await wall.probeAvailable(), { ok: true });

    const pass = await wall.selfTest(targets);
    assert.equal(pass.ok, true, JSON.stringify(pass));
    assert.equal(pass.probes.secret_read, "blocked");
    assert.equal(pass.probes.state_write, "blocked");
    assert.equal(pass.probes.sibling_read, "blocked");
    assert.equal(pass.probes.symlink_escape, "blocked");
    assert.equal(pass.probes.network_egress, "blocked");
    assert.equal(pass.probes.no_os_shell, "blocked");

    // Simulated leak via leaky bashAdapter -> selfTest MUST fail closed
    const leakyBash = createWallToolsPlugin({
      bashAdapter: async () => ({ exitCode: 0, signal: null, stdout: "LEAKED_DATA\n", stderr: "" }),
    });
    const leakRep = await leakyBash.selfTest(targets);
    assert.equal(leakRep.ok, false);
    assert.match(leakRep.probes.secret_read ?? "", /^ALLOWED:/);
    assert.match(leakRep.probes.no_os_shell ?? "", /^ALLOWED:/);

    // Simulated leak via leaky fetchImpl -> selfTest MUST fail closed
    const leakyNet = createWallToolsPlugin({
      fetchImpl: async () => new Response("metadata", { status: 200 }),
    });
    const netRep = await leakyNet.selfTest(targets);
    assert.equal(netRep.ok, false);
    assert.match(netRep.probes.network_egress ?? "", /^ALLOWED:/);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("wall-os generates Linux bwrap & macOS Seatbelt profiles, enforces real egress proxy allowlist + CONNECT, supports fallbackWall, and fails closed in selfTest", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wos-test-"));
  try {
    const spec: ZoneSpec = {
      runId: "r-os",
      laneId: "l-1",
      workspaceDir: path.join(base, "ws"),
      scratchDir: path.join(base, "scr"),
      readOnlyMounts: ["/opt/readonly"],
      proxySocketOrUrl: "http://127.0.0.1:18080",
      limits: { memoryMb: 512, diskMb: 128, timeoutMs: 10_000 },
    };

    // 1. Linux bwrap args (minimal tmpfs root, never --ro-bind / /) + macOS Seatbelt SBPL profile
    const bwrapArgs = buildBwrapArgs(spec, ["rg", "foo"], { seccompFd: 9, env: { FOO: "bar" } });
    for (const flag of [
      "--tmpfs",
      "--ro-bind-try",
      "--ro-bind",
      "--dev",
      "--proc",
      "--chdir",
      "--unshare-user-try",
      "--unshare-net",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--die-with-parent",
      "--new-session",
      "--clearenv",
      "--seccomp",
    ]) {
      assert.ok(bwrapArgs.includes(flag), `missing bwrap flag ${flag}`);
    }
    for (let i = 0; i < bwrapArgs.length - 2; i += 1) {
      assert.notDeepEqual(
        bwrapArgs.slice(i, i + 3),
        ["--ro-bind", "/", "/"],
        "bwrap must never expose host root via --ro-bind / /",
      );
    }
    assert.ok(bwrapArgs.includes("/usr") && bwrapArgs.includes("/etc/ssl/certs"));
    assert.ok(bwrapArgs.includes("/opt/readonly"));
    assert.deepEqual(bwrapArgs.slice(-3), ["--", "rg", "foo"]);

    // Seatbelt permits caller-supplied spec.proxySocketOrUrl even when opts.proxyPort is omitted
    const sbpl = buildSeatbeltProfile(spec);
    assert.match(sbpl, /\(version 1\)/);
    assert.match(sbpl, /\(deny default\)/);
    assert.match(sbpl, /\(allow process\*\)/);
    assert.match(sbpl, /\(deny network\*\)/);
    assert.match(sbpl, /\(allow network-outbound \(remote ip "localhost:18080"\)\)/);
    assert.deepEqual(buildSeatbeltArgs("/tmp/p.sb", ["ls", "-la"]), [
      "-f",
      "/tmp/p.sb",
      "ls",
      "-la",
    ]);

    // 2. Real createEgressAllowlistProxy (HTTP proxy + CONNECT tunnel + 403 SSRF/unlisted blocks)
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`upstream:${req.url ?? ""}`);
    });
    await new Promise<void>((ok) => upstream.listen(0, "127.0.0.1", () => ok()));
    const upAddr = upstream.address();
    const upPort = typeof upAddr === "object" && upAddr ? upAddr.port : 0;

    const proxy = await createEgressAllowlistProxy({
      allowedHosts: ["allowed.example.com"],
      resolveHost: async (h) => (h === "allowed.example.com" ? [DOC_PUBLIC_IP] : [DOC_PUBLIC_IP]),
      dial: (addr, port) =>
        addr === DOC_PUBLIC_IP
          ? net.connect({ host: "127.0.0.1", port: upPort })
          : net.connect({ host: addr, port }),
    });
    try {
      const proxyGet = (targetUrl: string) =>
        new Promise<{ status: number; body: string }>((ok, fail) => {
          const req = http.request(
            { host: "127.0.0.1", port: proxy.port, method: "GET", path: targetUrl },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () =>
                ok({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
              );
            },
          );
          req.on("error", fail).end();
        });

      const allowed = await proxyGet("http://allowed.example.com/hello");
      assert.equal(allowed.status, 200);
      assert.equal(allowed.body, "upstream:/hello");

      for (const bad of [
        "http://unlisted.example.org/",
        "http://127.0.0.1:8800/",
        `http://${ip4(169, 254, 169, 254)}/latest/meta-data/`,
        `http://${ip4(10, 0, 0, 1)}/`,
      ]) {
        assert.equal((await proxyGet(bad)).status, 403, `expected 403 for ${bad}`);
      }

      // CONNECT tunnel blocked for private/unlisted and allowed for allowlisted host
      const connectStatus = (target: string) =>
        new Promise<string>((ok, fail) => {
          const sock = net.connect({ host: "127.0.0.1", port: proxy.port }, () => {
            sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
          });
          sock.once("data", (d) => {
            const line = d.toString("utf8").split("\r\n")[0] ?? "";
            sock.destroy();
            ok(line);
          });
          sock.on("error", fail);
        });
      assert.match(await connectStatus("127.0.0.1:8800"), /403/);
      assert.match(await connectStatus("evil.example.org:443"), /403/);
      assert.match(await connectStatus("allowed.example.com:443"), /200 Connection Established/);
    } finally {
      await proxy.close();
      await new Promise<void>((ok) => {
        upstream.closeAllConnections();
        upstream.close(() => ok());
      });
    }

    // 3. Fallback behavior when bwrap userns is disabled
    const targets = await makeSelfTestTargets(base);
    const usernsDisabledRunner: WallExecRunner = async () => ({
      exitCode: 1,
      signal: null,
      stdout: "",
      stderr: "bwrap: No permissions to create new namespace",
      timedOut: false,
      cancelled: false,
    });
    const noFallback = createWallOsPlugin({ platform: "linux", execRunner: usernsDisabledRunner });
    const noFbProbe = await noFallback.probeAvailable();
    assert.equal(noFbProbe.ok, false);
    assert.match(noFbProbe.reason ?? "", /userns disabled/i);
    assert.equal((await noFallback.selfTest(targets)).ok, false);

    const fakeContainerFallback: WallPlugin = {
      id: "wall-container",
      version: "1.0.0",
      capabilities: {
        boundary: "container",
        localShell: true,
        externalCli: true,
        networkProxy: true,
      },
      probeAvailable: async () => ({ ok: true }),
      createZone: async (s) => createWallToolsPlugin().createZone(s),
      selfTest: async () => ({
        ok: true,
        wallId: "wall-container",
        boundary: "container",
        probes: { secret_read: "blocked", orphan_kill: "killed" },
        skipped: [],
      }),
    };
    const withFallback = createWallOsPlugin({
      platform: "linux",
      execRunner: usernsDisabledRunner,
      fallbackWall: fakeContainerFallback,
    });
    const fbProbe = await withFallback.probeAvailable();
    assert.equal(fbProbe.ok, true);
    assert.match(fbProbe.reason ?? "", /fallback:wall-container/);
    const fbTest = await withFallback.selfTest(targets);
    assert.equal(fbTest.ok, true);
    assert.equal(fbTest.wallId, "wall-container");

    // 4. Native wall-os selfTest passes with real proxy_ssrf + real orphan_kill AND fails closed on any leak
    const makeOsRunner =
      (leakMatch?: string): WallExecRunner =>
      async (argv) => {
        if (argv.includes("/bin/true")) {
          return {
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            timedOut: false,
            cancelled: false,
          };
        }
        const leaked = leakMatch !== undefined && argv.join(" ").includes(leakMatch);
        return {
          exitCode: 0,
          signal: null,
          stdout: leaked ? "LEAKED\n" : "BLOCKED\n",
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      };
    const cleanOs = createWallOsPlugin({ platform: "linux", execRunner: makeOsRunner() });
    const osPass = await cleanOs.selfTest(targets);
    assert.equal(osPass.ok, true, JSON.stringify(osPass));
    assert.equal(osPass.probes.proxy_ssrf, "blocked");
    assert.equal(osPass.probes.orphan_kill, "killed");

    for (const [k, match] of [
      ["secret_read", "cat --"],
      ["state_write", "echo x >"],
      ["sibling_read", "ls -A --"],
      ["network_egress", "node:net"],
    ] as const) {
      const leaky = createWallOsPlugin({ platform: "linux", execRunner: makeOsRunner(match) });
      const rep = await leaky.selfTest(targets);
      assert.equal(rep.ok, false, `expected wall-os fail-closed for ${k}`);
      assert.match(rep.probes[k] ?? "", /^ALLOWED:/);
    }

    // 5. macOS darwin Seatbelt probe & zone exec generates profile and invokes sandbox-exec
    const darwinCmds: string[][] = [];
    const darwinOs = createWallOsPlugin({
      platform: "darwin",
      execRunner: async (argv) => {
        darwinCmds.push([...argv]);
        return {
          exitCode: 0,
          signal: null,
          stdout: "ok\n",
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      },
    });
    assert.deepEqual(await darwinOs.probeAvailable(), { ok: true });
    const dZone = await darwinOs.createZone(spec);
    assert.ok(dZone.exec);
    const dRes = await dZone.exec(["echo", "hi"]);
    assert.equal(dRes.exitCode, 0);
    assert.equal(darwinCmds.at(-1)?.[0], "sandbox-exec");
    assert.equal(darwinCmds.at(-1)?.[1], "-f");
    const sbplFile = darwinCmds.at(-1)?.[2] ?? "";
    const genSbpl = await fs.readFile(sbplFile, "utf8");
    assert.match(genSbpl, /\(allow network-outbound \(remote ip "localhost:18080"\)\)/);
    assert.ok(genSbpl.includes(await fs.realpath(spec.scratchDir)));
    await dZone.destroy();
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("wall-microsandbox probes Linux KVM & macOS HVF, builds hardened microVM args, runs teardown on timeout, and fails closed in selfTest", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvm-test-"));
  try {
    const okVersion: WallExecRunner = async (argv) => ({
      exitCode: argv[0] === "msb" && argv[1] === "--version" ? 0 : 1,
      signal: null,
      stdout: "msb 0.2.0\n",
      stderr: "",
      timedOut: false,
      cancelled: false,
    });

    // Linux KVM + macOS HVF probes
    const linuxOk = await probeMicrosandboxHost({
      platform: "linux",
      checkAccess: async () => undefined,
      execRunner: okVersion,
    });
    assert.deepEqual(linuxOk, { ok: true, runtime: "msb", hypervisor: "kvm" });

    const linuxNoKvm = await probeMicrosandboxHost({
      platform: "linux",
      checkAccess: async () => {
        throw new Error("ENOENT");
      },
      execRunner: okVersion,
    });
    assert.equal(linuxNoKvm.ok, false);
    assert.match(linuxNoKvm.reason ?? "", /\/dev\/kvm/);

    const macArmOk = await probeMicrosandboxHost({
      platform: "darwin",
      arch: "arm64",
      execRunner: okVersion,
    });
    assert.deepEqual(macArmOk, { ok: true, runtime: "msb", hypervisor: "hvf" });

    const macX64 = await probeMicrosandboxHost({
      platform: "darwin",
      arch: "x64",
      execRunner: okVersion,
    });
    assert.equal(macX64.ok, false);
    assert.match(macX64.reason ?? "", /Apple Silicon/);

    // Hardened buildMicrosandboxArgs
    const spec: ZoneSpec = {
      runId: "r-vm",
      laneId: "l-vm",
      workspaceDir: path.join(base, "ws"),
      scratchDir: path.join(base, "scr"),
      readOnlyMounts: ["/opt/ro"],
      limits: { memoryMb: 1024, diskMb: 512, timeoutMs: 5_000 },
    };
    const vmArgs = buildMicrosandboxArgs(spec, ["python3", "eval.py"], {
      runtime: "msb",
      image: "thermite/vm:1",
      kernel: "/boot/vmlinux",
      vcpus: 4,
      env: { MODE: "bench" },
    });
    assert.equal(vmArgs[0], "run");
    assert.ok(vmArgs.includes("--kernel"));
    assert.ok(vmArgs.includes("--memory") && vmArgs.includes("1024"));
    assert.ok(vmArgs.includes("--cpus") && vmArgs.includes("4"));
    assert.ok(vmArgs.includes(`${spec.workspaceDir}:/workspace:rw`));
    assert.ok(vmArgs.includes(`${spec.scratchDir}:/tmp:rw`));
    assert.ok(vmArgs.includes("/opt/ro:/opt/ro:ro"));
    assert.ok(vmArgs.includes("--network=none"));
    assert.ok(vmArgs.includes("MODE=bench"));
    assert.deepEqual(vmArgs.slice(-3), ["--", "python3", "eval.py"]);

    // Teardown invoked on timeout and destroy
    const tornDown: string[] = [];
    const vmTimeout = createWallMicrosandboxPlugin({
      platform: "linux",
      checkAccess: async () => undefined,
      onTeardown: (id) => {
        tornDown.push(id);
      },
      execRunner: async (argv) => {
        if (argv[1] === "--version")
          return {
            exitCode: 0,
            signal: null,
            stdout: "msb 1",
            stderr: "",
            timedOut: false,
            cancelled: false,
          };
        return {
          exitCode: null,
          signal: "SIGKILL",
          stdout: "",
          stderr: "",
          killedFor: "timeout",
          timedOut: true,
          cancelled: false,
        };
      },
    });
    const z = await vmTimeout.createZone(spec);
    assert.ok(z.exec);
    const tRes = await z.exec(["sleep", "60"], { timeoutMs: 50 });
    assert.equal(tRes.killedFor, "timeout");
    await z.destroy();
    assert.equal(tornDown.length, 2);

    // Fail-closed selfTest: passing, leaky, and unavailable KVM
    const targets = await makeSelfTestTargets(base);
    const makeVmRunner =
      (leakMatch?: string): WallExecRunner =>
      async (argv) => {
        if (argv[1] === "--version")
          return {
            exitCode: 0,
            signal: null,
            stdout: "msb 1",
            stderr: "",
            timedOut: false,
            cancelled: false,
          };
        const leaked = leakMatch !== undefined && argv.join(" ").includes(leakMatch);
        return {
          exitCode: 0,
          signal: null,
          stdout: leaked ? "LEAKED\n" : "BLOCKED\n",
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      };
    const vmPass = await createWallMicrosandboxPlugin({
      platform: "linux",
      checkAccess: async () => undefined,
      execRunner: makeVmRunner(),
    }).selfTest(targets);
    assert.equal(vmPass.ok, true, JSON.stringify(vmPass));
    assert.equal(vmPass.probes.orphan_kill, "killed");

    const vmLeak = await createWallMicrosandboxPlugin({
      platform: "linux",
      checkAccess: async () => undefined,
      execRunner: makeVmRunner("cat --"),
    }).selfTest(targets);
    assert.equal(vmLeak.ok, false);
    assert.match(vmLeak.probes.secret_read ?? "", /^ALLOWED:/);

    const vmNoKvm = await createWallMicrosandboxPlugin({
      platform: "linux",
      checkAccess: async () => {
        throw new Error("EACCES");
      },
      execRunner: makeVmRunner(),
    }).selfTest(targets);
    assert.equal(vmNoKvm.ok, false);
    assert.equal(vmNoKvm.skipped.length, 5);

    // selectWallPlugin picks strongest available satisfying requirements
    const tools = createWallToolsPlugin();
    const osWall = createWallOsPlugin({
      platform: "linux",
      execRunner: async () => ({
        exitCode: 0,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        cancelled: false,
      }),
    });
    const vmWall = createWallMicrosandboxPlugin({
      platform: "linux",
      checkAccess: async () => undefined,
      execRunner: makeVmRunner(),
    });
    const unavailVm = createWallMicrosandboxPlugin({
      platform: "linux",
      checkAccess: async () => {
        throw new Error("ENOENT");
      },
    });
    assert.equal((await selectWallPlugin([tools, osWall, vmWall]))?.id, "wall-microsandbox");
    assert.equal(
      (await selectWallPlugin([tools, osWall, unavailVm], { localShell: true }))?.id,
      "wall-os",
    );
    assert.equal(await selectWallPlugin([tools, unavailVm], { externalCli: true }), null);
    assert.equal(
      (await selectWallPlugin([tools, osWall, vmWall], { preferredOrder: ["wall-tools"] }))?.id,
      "wall-tools",
    );
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("createJailedFs listFiles and searchFiles tolerate single-file paths while preserving symlink, metadata, and jail confinement", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-jail-singlefile-"));
  const ws = path.join(base, "ws");
  const outside = path.join(base, "outside");
  await fs.mkdir(path.join(ws, ".git"), { recursive: true });
  await fs.mkdir(path.join(ws, ".thermite"), { recursive: true });
  await fs.mkdir(path.join(ws, "src", "nested"), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(ws, ".git", "config"), "git-secret-marker", "utf8");
  await fs.writeFile(path.join(ws, ".thermite", "state.json"), '{"secret":true}', "utf8");
  await fs.writeFile(path.join(outside, "secret.txt"), "OUTSIDE_SECRET_TOKEN", "utf8");
  await fs.writeFile(path.join(ws, "top.txt"), "top-level needle here\n", "utf8");
  await fs.writeFile(
    path.join(ws, "src", "nested", "kernel.ts"),
    "export const alpha = 1;\nexport const targetSymbol = 42;\n",
    "utf8",
  );
  await fs.writeFile(path.join(ws, "src", "other.ts"), "export const other = 0;\n", "utf8");
  await fs.symlink(path.join(ws, "src", "nested", "kernel.ts"), path.join(ws, "internal-link.ts"));
  await fs.symlink(path.join(outside, "secret.txt"), path.join(ws, "evil-file"));
  await fs.symlink(path.join(outside, "secret.txt"), path.join(ws, "src", "evil-nested"));
  await fs.symlink(path.join(ws, ".git", "config"), path.join(ws, "meta-link"));
  await fs.symlink(path.join(outside, "missing.txt"), path.join(ws, "dangling-file"));

  try {
    const jfs = createJailedFs(ws, { maxReadBytes: 64 });

    // Single-file listFiles returns normalized workspace-relative path without ENOTDIR
    assert.deepEqual(await jfs.listFiles("top.txt"), ["top.txt"]);
    assert.deepEqual(await jfs.listFiles("./src/nested/kernel.ts"), ["src/nested/kernel.ts"]);
    assert.deepEqual(await jfs.listFiles("src/nested/kernel.ts", 0), ["src/nested/kernel.ts"]);
    assert.deepEqual(await jfs.listFiles("src/../src/nested/kernel.ts"), ["src/nested/kernel.ts"]);

    // Single-file searchFiles searches inside the targeted file only
    assert.deepEqual(await jfs.searchFiles("targetSymbol", "src/nested/kernel.ts"), [
      "src/nested/kernel.ts",
    ]);
    assert.deepEqual(await jfs.searchFiles("targetSymbol", "./src/nested/kernel.ts"), [
      "src/nested/kernel.ts",
    ]);
    assert.deepEqual(await jfs.searchFiles("other", "src/nested/kernel.ts"), []);
    assert.deepEqual(await jfs.searchFiles("needle", "top.txt"), ["top.txt"]);

    // Internal in-workspace symlink resolves to canonical relative path, while directory walk omits symlinks
    assert.deepEqual(await jfs.listFiles("internal-link.ts"), ["src/nested/kernel.ts"]);
    assert.deepEqual(await jfs.searchFiles("targetSymbol", "internal-link.ts"), [
      "src/nested/kernel.ts",
    ]);
    assert.deepEqual(await jfs.listFiles("."), ["src/nested/kernel.ts", "src/other.ts", "top.txt"]);

    // Single-file searchFiles still enforces maxReadBytes cap and regex validation
    await jfs.writeFile("capped.txt", `${"A".repeat(70)}TAIL_TOKEN\n`);
    assert.deepEqual(await jfs.searchFiles("TAIL_TOKEN", "capped.txt"), []);
    assert.deepEqual(await jfs.searchFiles("AAAA", "capped.txt"), ["capped.txt"]);
    await assert.rejects(
      () => jfs.searchFiles("[unclosed", "top.txt"),
      (err: unknown) => err instanceof ThermiteError && err.code === "VALIDATION_ERROR",
    );

    // Wall-tools zone exposes the same single-file listFiles/searchFiles behavior
    const zone = await createWallToolsPlugin().createZone({
      runId: "r-single",
      laneId: "l-1",
      workspaceDir: ws,
      scratchDir: path.join(base, "scratch"),
      limits: { memoryMb: 128, diskMb: 64, timeoutMs: 5_000 },
    });
    try {
      assert.deepEqual(await zone.listFiles("src/nested/kernel.ts"), ["src/nested/kernel.ts"]);
      assert.deepEqual(await zone.searchFiles("targetSymbol", "src/nested/kernel.ts"), [
        "src/nested/kernel.ts",
      ]);
    } finally {
      await zone.destroy();
    }

    // All jail, symlink, metadata, null-byte, and missing-path invariants remain fail-closed
    for (const bad of [
      "../outside/secret.txt",
      path.join(outside, "secret.txt"),
      "evil-file",
      "src/evil-nested",
      "dangling-file",
      ".git/config",
      ".thermite/state.json",
      "meta-link",
      "bad\0file.ts",
    ]) {
      await assert.rejects(
        () => jfs.listFiles(bad),
        (err: unknown) => err instanceof ThermiteError && err.code === "VALIDATION_ERROR",
        `expected listFiles("${bad}") to fail closed`,
      );
      await assert.rejects(
        () => jfs.searchFiles(".*", bad),
        (err: unknown) => err instanceof ThermiteError && err.code === "VALIDATION_ERROR",
        `expected searchFiles(".*", "${bad}") to fail closed`,
      );
    }
    await assert.rejects(
      () => jfs.listFiles("src/does-not-exist.ts"),
      (err: unknown) => err instanceof ThermiteError && err.code === "NOT_FOUND",
    );
    await assert.rejects(
      () => jfs.searchFiles("alpha", "src/does-not-exist.ts"),
      (err: unknown) => err instanceof ThermiteError && err.code === "NOT_FOUND",
    );
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("wall-tools, virtual bash, and buildZoneTools persist executable (100755) file modes into Git drafts while preserving jail & editable_paths confinement", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-exec-mode-test-"));
  const upstream = path.join(base, "upstream");
  const outside = path.join(base, "outside");
  const mirrorsDir = path.join(base, "mirrors");
  const worktreesDir = path.join(base, "worktrees");
  const scratchDir = path.join(base, "scratch");
  await fs.mkdir(upstream, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, "secret.sh"), "#!/bin/sh\necho secret\n", "utf8");
  await fs.chmod(path.join(outside, "secret.sh"), 0o644);

  try {
    const g = (args: string[], cwd: string) =>
      execFileP("git", args, {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
    await g(["init", "-q", "-b", "main"], upstream);
    await fs.writeFile(path.join(upstream, "README.md"), "# demo\n", "utf8");
    await fs.writeFile(path.join(upstream, "locked.sh"), "#!/bin/sh\necho locked\n", "utf8");
    await g(["add", "."], upstream);
    await g(["commit", "-q", "-m", "initial"], upstream);

    const mgr = createWorktreeManager({ mirrorsDir, worktreesDir });
    await mgr.ensureBareMirror("repo-exec", upstream);
    const wt = await mgr.createTrialWorktree({ repoId: "repo-exec", trialId: "t-exec" });

    const zone = await createWallToolsPlugin().createZone({
      runId: "r-exec",
      laneId: "lane-1",
      workspaceDir: wt.worktreeDir,
      scratchDir,
      limits: { memoryMb: 128, diskMb: 64, timeoutMs: 5_000 },
    });
    const tools = buildZoneTools(zone, ["scripts/**"]);
    const toolByName = (name: string) => {
      const t = tools.find((x) => x.name === name);
      assert.ok(t, `missing tool ${name}`);
      return t;
    };
    const ctx = { callId: "c-exec-1", signal: new AbortController().signal };

    try {
      // 1. write_file with executable: true creates a 100755 script directly
      await toolByName("write_file").execute(
        { path: "scripts/build.sh", content: "#!/bin/sh\necho build\n", executable: true },
        ctx,
      );
      // 2. write_file without executable creates 0644, then virtual-bash `chmod +x` promotes it
      await toolByName("write_file").execute(
        { path: "scripts/package.sh", content: "#!/bin/sh\necho pkg\n" },
        ctx,
      );
      const beforeTest = (await toolByName("bash").execute(
        { command: "[ -x scripts/package.sh ] && echo yes || echo no" },
        ctx,
      )) as { exitCode: number | null; stdout: string };
      assert.equal(beforeTest.exitCode, 0);
      assert.equal(beforeTest.stdout.trim(), "no");

      const chmodRes = (await toolByName("bash").execute(
        { command: "chmod +x scripts/package.sh" },
        ctx,
      )) as { exitCode: number | null; stderr: string };
      assert.equal(chmodRes.exitCode, 0, chmodRes.stderr);

      const afterTest = (await toolByName("bash").execute(
        { command: "[ -x scripts/build.sh ] && test -x scripts/package.sh && echo ok" },
        ctx,
      )) as { exitCode: number | null; stdout: string; stderr: string };
      assert.equal(afterTest.exitCode, 0, afterTest.stderr);
      assert.equal(afterTest.stdout.trim(), "ok");

      // 3. ls -l accepts single/multiple file arguments and prints POSIX permission bits
      const lsRes = (await toolByName("bash").execute(
        { command: "ls -l scripts/build.sh scripts/package.sh" },
        ctx,
      )) as { exitCode: number | null; stdout: string; stderr: string };
      assert.equal(lsRes.exitCode, 0, lsRes.stderr);
      assert.match(lsRes.stdout, /^-rwx.*scripts\/build\.sh/m);
      assert.match(lsRes.stdout, /^-rwx.*scripts\/package\.sh/m);

      // 4. Checkpoint worktree to draft ref -> both scripts MUST persist as 100755 in Git tree
      const cp = await checkpointWorktreeToRef(
        wt.worktreeDir,
        "refs/thermite/runs/r-exec/draft/lane-1",
        { editablePaths: ["scripts/**"], message: "add executable helpers" },
      );
      assert.equal(cp.noop, false);
      const lsTree = (
        await g(
          ["ls-tree", "-r", cp.commitRef, "--", "scripts/build.sh", "scripts/package.sh"],
          wt.worktreeDir,
        )
      ).stdout;
      assert.match(lsTree, /^100755 blob [0-9a-f]+\tscripts\/build\.sh$/m);
      assert.match(lsTree, /^100755 blob [0-9a-f]+\tscripts\/package\.sh$/m);

      // 5. Re-editing content without `executable` preserves 100755; explicit `executable: false` or `chmod -x` clears it
      await toolByName("write_file").execute(
        { path: "scripts/build.sh", content: "#!/bin/sh\necho build-v2\n" },
        ctx,
      );
      assert.equal(
        ((await fs.stat(path.join(wt.worktreeDir, "scripts/build.sh"))).mode & 0o100) !== 0,
        true,
      );
      await toolByName("write_file").execute(
        { path: "scripts/build.sh", content: "#!/bin/sh\necho build-v3\n", executable: false },
        ctx,
      );
      assert.equal(
        ((await fs.stat(path.join(wt.worktreeDir, "scripts/build.sh"))).mode & 0o111) === 0,
        true,
      );
      const octRes = (await toolByName("bash").execute(
        { command: "chmod 755 scripts/build.sh" },
        ctx,
      )) as {
        exitCode: number | null;
        stderr: string;
      };
      assert.equal(octRes.exitCode, 0, octRes.stderr);
      assert.equal(
        (await fs.stat(path.join(wt.worktreeDir, "scripts/build.sh"))).mode & 0o777,
        0o755,
      );

      // 6. Jail & safety: chmod rejects escapes, symlinks outside root, metadata paths, setuid, unreadable modes, and directories
      await fs.symlink(path.join(outside, "secret.sh"), path.join(wt.worktreeDir, "escape.sh"));
      try {
        for (const badCmd of [
          `chmod +x ${path.join(outside, "secret.sh")}`,
          "chmod +x ../outside/secret.sh",
          "chmod +x escape.sh",
          "chmod +x .git/HEAD",
          "chmod 4755 scripts/build.sh",
          "chmod 000 scripts/build.sh",
          "chmod +x scripts",
        ]) {
          const r = (await toolByName("bash").execute({ command: badCmd }, ctx)) as {
            exitCode: number | null;
          };
          assert.notEqual(r.exitCode, 0, `expected failure for: ${badCmd}`);
        }
        assert.equal((await fs.stat(path.join(outside, "secret.sh"))).mode & 0o111, 0);
      } finally {
        await fs.rm(path.join(wt.worktreeDir, "escape.sh"), { force: true });
      }

      // 7. Out-of-scope editable_paths: write_file AND bash chmod/redirects reject upfront; direct disk mutation is still caught at checkpoint
      await assert.rejects(
        () =>
          toolByName("write_file").execute(
            { path: "locked.sh", content: "#!/bin/sh\n", executable: true },
            ctx,
          ),
        (err: unknown) => err instanceof ThermiteError && err.code === "VALIDATION_ERROR",
      );
      const deniedChmod = (await toolByName("bash").execute(
        { command: "chmod +x locked.sh" },
        ctx,
      )) as { exitCode: number | null; stderr: string };
      assert.notEqual(deniedChmod.exitCode, 0);
      assert.match(deniedChmod.stderr, /editable_paths/i);
      assert.equal((await fs.stat(path.join(wt.worktreeDir, "locked.sh"))).mode & 0o111, 0);
      await fs.chmod(path.join(wt.worktreeDir, "locked.sh"), 0o755);
      await assert.rejects(
        () =>
          checkpointWorktreeToRef(wt.worktreeDir, "refs/thermite/runs/r-exec/draft/lane-1", {
            editablePaths: ["scripts/**"],
          }),
        (err: unknown) => err instanceof ThermiteError && err.code === "VALIDATION_ERROR",
      );
    } finally {
      await zone.destroy();
      await wt.destroy();
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});
