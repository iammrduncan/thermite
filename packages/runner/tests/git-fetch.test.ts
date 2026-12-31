import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildGitFetchEnv, fetchCommitFromControl, GIT_SAFE_ARGS } from "../src/index.ts";

function runGitSync(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Thermite Test",
      GIT_AUTHOR_EMAIL: "test@thermite.local",
      GIT_COMMITTER_NAME: "Thermite Test",
      GIT_COMMITTER_EMAIL: "test@thermite.local",
    },
  }).trim();
}

async function createDumbHttpBareRepo(rootDir: string): Promise<{
  bareDir: string;
  commitSha: string;
}> {
  const workDir = join(rootDir, "src-repo");
  const bareDir = join(rootDir, "remote.git");
  await mkdir(workDir, { recursive: true });
  runGitSync(["init", "-q", "-b", "main"], workDir);
  await writeFile(join(workDir, "README.md"), "hello thermite\n", "utf8");
  runGitSync(["add", "README.md"], workDir);
  runGitSync(["commit", "-q", "-m", "initial"], workDir);
  const commitSha = runGitSync(["rev-parse", "HEAD"], workDir);
  runGitSync(["clone", "--bare", "-q", workDir, bareDir], rootDir);
  runGitSync(["update-server-info"], bareDir);
  return { bareDir, commitSha };
}

function startAuthGitHttpServer(
  bareDir: string,
  realGit: string,
  expectedToken: string,
  opts?: { failWithTokenEcho?: boolean },
): Promise<{
  url: string;
  seenAuthHeaders: (string | undefined)[];
  close: () => Promise<void>;
}> {
  const seenAuthHeaders: (string | undefined)[] = [];
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    seenAuthHeaders.push(typeof auth === "string" ? auth : undefined);
    if (opts?.failWithTokenEcho) {
      res.statusCode = 403;
      res.end(`Forbidden for token Authorization: Bearer ${expectedToken} (${expectedToken})`);
      return;
    }
    if (auth !== `Bearer ${expectedToken}`) {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (
      req.method === "GET" &&
      reqUrl.pathname === "/git/repo.git/info/refs" &&
      reqUrl.searchParams.get("service") === "git-upload-pack"
    ) {
      res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
      res.write("001e# service=git-upload-pack\n0000");
      const proc = spawn(
        realGit,
        [
          "-c",
          "uploadpack.allowReachableSHA1InWant=true",
          "-c",
          "uploadpack.allowAnySHA1InWant=true",
          "upload-pack",
          "--stateless-rpc",
          "--advertise-refs",
          bareDir,
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      proc.stdout.pipe(res);
      return;
    }
    if (req.method === "POST" && reqUrl.pathname === "/git/repo.git/git-upload-pack") {
      res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
      const proc = spawn(
        realGit,
        [
          "-c",
          "uploadpack.allowReachableSHA1InWant=true",
          "-c",
          "uploadpack.allowAnySHA1InWant=true",
          "upload-pack",
          "--stateless-rpc",
          bareDir,
        ],
        { stdio: ["pipe", "pipe", "ignore"] },
      );
      req.pipe(proc.stdin);
      proc.stdout.pipe(res);
      return;
    }
    res.statusCode = 404;
    res.end("Not found");
  });
  return new Promise((res, rej) => {
    server.once("error", rej).listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      res({
        url: `http://127.0.0.1:${port}/git/repo.git`,
        seenAuthHeaders,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

test("buildGitFetchEnv sets GIT_CONFIG_COUNT auth env, disables prompts, and strips inherited GIT_CONFIG_*", () => {
  const tok = ["thm", "git", "unit_env_token_001"].join("_");
  const ambient: NodeJS.ProcessEnv = {
    PATH: "/usr/bin",
    GIT_CONFIG_COUNT: "9",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: "stale-value",
    GIT_CONFIG_KEY_1: "core.sshCommand",
    GIT_CONFIG_VALUE_1: "evil",
  };

  const withAuth = buildGitFetchEnv(tok, ambient);
  assert.equal(withAuth.GIT_TERMINAL_PROMPT, "0");
  assert.equal(withAuth.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(withAuth.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(withAuth.GIT_ATTR_NOSYSTEM, "1");
  assert.equal(withAuth.GCM_INTERACTIVE, "never");
  assert.equal(withAuth.GIT_CONFIG_COUNT, "1");
  assert.equal(withAuth.GIT_CONFIG_KEY_0, "http.extraHeader");
  assert.equal(withAuth.GIT_CONFIG_VALUE_0, `Authorization: Bearer ${tok}`);
  assert.equal(withAuth.GIT_CONFIG_KEY_1, undefined);
  assert.equal(withAuth.GIT_CONFIG_VALUE_1, undefined);

  const withoutAuth = buildGitFetchEnv(undefined, ambient);
  assert.equal(withoutAuth.GIT_TERMINAL_PROMPT, "0");
  assert.equal(withoutAuth.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(withoutAuth.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(withoutAuth.GIT_ATTR_NOSYSTEM, "1");
  assert.equal(withoutAuth.GIT_CONFIG_COUNT, undefined);
  assert.equal(withoutAuth.GIT_CONFIG_KEY_0, undefined);
  assert.equal(withoutAuth.GIT_CONFIG_VALUE_0, undefined);

  assert.deepEqual(GIT_SAFE_ARGS, [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.sshCommand=false",
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "filter.lfs.smudge=",
    "-c",
    "filter.lfs.process=",
    "-c",
    "core.autocrlf=false",
  ]);
});

test("fetchCommitFromControl passes jobToken strictly via GIT_CONFIG_COUNT env (never argv), enforces safe git flags, and scrubs errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-git-fetch-hardened-"));
  const prevPath = process.env.PATH ?? "";
  try {
    const { bareDir, commitSha } = await createDumbHttpBareRepo(dir);
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const tok = ["thm", "git", "fetch_hardened_token_999"].join("_");
    const srv = await startAuthGitHttpServer(bareDir, realGit, tok);

    // Wrap real git via a PATH shim to capture exact argv & GIT_* env of every spawned git command.
    const shimDir = join(dir, "bin");
    const logPath = join(dir, "git-invocations.jsonl");
    await mkdir(shimDir, { recursive: true });
    const shimPath = join(shimDir, "git");
    await writeFile(
      shimPath,
      [
        `#!${process.execPath}`,
        'const fs = require("node:fs");',
        'const cp = require("node:child_process");',
        `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({`,
        "  argv: process.argv.slice(2),",
        "  env: {",
        "    GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT ?? null,",
        "    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? null,",
        "    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM ?? null,",
        "    GIT_ATTR_NOSYSTEM: process.env.GIT_ATTR_NOSYSTEM ?? null,",
        "    GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT ?? null,",
        "    GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0 ?? null,",
        "    GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0 ?? null,",
        "  },",
        '}) + "\\n");',
        `const res = cp.spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: "inherit" });`,
        "process.exit(res.status ?? 1);",
      ].join("\n"),
      "utf8",
    );
    await chmod(shimPath, 0o755);

    process.env.PATH = `${shimDir}:${prevPath}`;
    try {
      const targetDir = join(dir, "checkout");
      const fetched = await fetchCommitFromControl({
        repoUrl: srv.url,
        commitRef: commitSha,
        jobToken: tok,
        targetDir,
      });
      assert.equal(fetched.commitSha, commitSha);
      assert.ok(
        srv.seenAuthHeaders.length >= 1 && srv.seenAuthHeaders.every((h) => h === `Bearer ${tok}`),
        `expected git fetch to send Bearer header via GIT_CONFIG_COUNT, got ${JSON.stringify(srv.seenAuthHeaders)}`,
      );

      const records = (await readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              argv: string[];
              env: Record<string, string | null>;
            },
        );
      assert.equal(records.length, 4, "expected init, fetch, checkout, rev-parse");

      for (const rec of records) {
        // Token and http.extraHeader must NEVER appear in process argv (/proc/<pid>/cmdline).
        assert.equal(
          rec.argv.some((a) => a.includes(tok) || a.includes("http.extraHeader")),
          false,
          `token/header leaked into git argv: ${JSON.stringify(rec.argv)}`,
        );
        // Safe git flags must be present on EVERY invocation.
        assert.deepEqual(rec.argv.slice(0, GIT_SAFE_ARGS.length), [...GIT_SAFE_ARGS]);
        assert.equal(rec.env.GIT_TERMINAL_PROMPT, "0");
        assert.equal(rec.env.GIT_CONFIG_GLOBAL, "/dev/null");
        assert.equal(rec.env.GIT_CONFIG_NOSYSTEM, "1");
        assert.equal(rec.env.GIT_ATTR_NOSYSTEM, "1");
      }

      const fetchRec = records.find((r) => r.argv.includes("fetch"));
      assert.ok(fetchRec, "expected a git fetch invocation");
      assert.equal(fetchRec.env.GIT_CONFIG_COUNT, "1");
      assert.equal(fetchRec.env.GIT_CONFIG_KEY_0, "http.extraHeader");
      assert.equal(fetchRec.env.GIT_CONFIG_VALUE_0, `Authorization: Bearer ${tok}`);

      // Non-fetch invocations must NOT receive the auth token in env either.
      for (const nonFetch of records.filter((r) => !r.argv.includes("fetch"))) {
        assert.equal(nonFetch.env.GIT_CONFIG_COUNT, null);
        assert.equal(nonFetch.env.GIT_CONFIG_KEY_0, null);
        assert.equal(nonFetch.env.GIT_CONFIG_VALUE_0, null);
      }

      // Token must never be persisted to .git/config.
      const gitConfig = await readFile(join(targetDir, ".git", "config"), "utf8");
      assert.equal(gitConfig.includes(tok), false);
    } finally {
      process.env.PATH = prevPath;
      await srv.close();
    }

    // Error path redacts token even if remote echoes it in stderr.
    const failSrv = await startAuthGitHttpServer(bareDir, realGit, tok, {
      failWithTokenEcho: true,
    });
    try {
      await assert.rejects(
        () =>
          fetchCommitFromControl({
            repoUrl: failSrv.url,
            commitRef: commitSha,
            jobToken: tok,
            targetDir: join(dir, "fail-checkout"),
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.message.includes(tok), false, "token must be redacted from git errors");
          return true;
        },
      );
    } finally {
      await failSrv.close();
    }

    // Rejects unsafe inputs cleanly.
    await assert.rejects(
      () =>
        fetchCommitFromControl({
          repoUrl: "--upload-pack=evil",
          commitRef: commitSha,
          jobToken: tok,
          targetDir: join(dir, "bad-url"),
        }),
      /Invalid repoUrl/,
    );
    await assert.rejects(
      () =>
        fetchCommitFromControl({
          repoUrl: "http://127.0.0.1/git/repo.git",
          commitRef: commitSha,
          jobToken: "bad\rtoken\nheader",
          targetDir: join(dir, "bad-tok"),
        }),
      /Invalid jobToken/,
    );
  } finally {
    process.env.PATH = prevPath;
    await rm(dir, { recursive: true, force: true });
  }
});
