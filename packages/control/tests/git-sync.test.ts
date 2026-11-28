import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createDoorExecutor } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import type { GitChampionPolicy, RunState } from "@thermite/core/machine";
import { createPluginHost, parsePluginManifest } from "@thermite/core/plugin";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import {
  applyIncrementalPull,
  buildHttpsAuthEnv,
  createGitSyncPlugin,
  createIncrementalBundle,
  GIT_SYNC_MANIFEST,
  type GitSyncProvidedApi,
  parseGitHubRepoSlug,
  scrubStrings,
  syncGitHubPullRequest,
} from "../src/plugins/git-sync/index.ts";
import { createControlRecord, migrateControlDb } from "../src/record/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileP = promisify(execFile);
const ID_ENV = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@local",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@local",
  GIT_TERMINAL_PROMPT: "0",
};
const ACTOR = { principalId: "owner-1", principalKind: "owner_session" as const };

async function runGit(args: readonly string[], cwd?: string): Promise<string> {
  const res = await execFileP("git", [...args], { cwd, env: { ...process.env, ...ID_ENV } });
  return res.stdout.trim();
}

async function setupGitFixture(baseDir: string) {
  const originBare = path.join(baseDir, "origin.git");
  const workDir = path.join(baseDir, "work");
  const mirrorBare = path.join(baseDir, "mirror.git");
  await runGit(["init", "--bare", "--initial-branch=main", originBare]);
  await runGit(["clone", originBare, workDir]);
  await fs.writeFile(path.join(workDir, "kernel.c"), "int base = 1;\n".repeat(400), "utf8");
  await runGit(["add", "kernel.c"], workDir);
  await runGit(["commit", "-m", "initial commit"], workDir);
  await runGit(["push", "origin", "HEAD:refs/heads/main"], workDir);
  const baseSha = await runGit(["rev-parse", "HEAD"], workDir);
  await runGit(["clone", "--bare", originBare, mirrorBare]);
  return { originBare, workDir, mirrorBare, baseSha };
}

async function addCommitToMirror(
  workDir: string,
  mirrorBare: string,
  fileName: string,
  content: string,
  msg: string,
): Promise<string> {
  await fs.writeFile(path.join(workDir, fileName), content, "utf8");
  await runGit(["add", fileName], workDir);
  await runGit(["commit", "-m", msg], workDir);
  const sha = await runGit(["rev-parse", "HEAD"], workDir);
  await runGit(["push", mirrorBare, `${sha}:refs/heads/staging`], workDir);
  return sha;
}

async function createHarness(opts: {
  mirrorBare: string;
  gitPolicy: GitChampionPolicy;
  remoteUrl?: string | null;
  bundlesDir?: string;
  fetch?: typeof fetch;
  secrets?: Record<string, string>;
  settings?: Record<string, string>;
  runId?: string;
  campaignId?: string;
}) {
  const sql = await createTestPgSql();
  await migrateControlDb(sql);
  const record = await createControlRecord({ sql });
  const door = createDoorExecutor({
    handlers: {},
    installedPluginPrefixes: ["git-sync"],
  });
  const secretMap = new Map<string, string>(Object.entries(opts.secrets ?? {}));
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async (name, input, grant) =>
      door.execute(name, input, { principalId: "plugin:git-sync", grant, nowMs: Date.now() }),
    registerPluginActions: (p, b) => door.registerPluginActions(p, b),
    unregisterPluginActions: (p) => door.unregisterPluginActions(p),
  });
  const plugin = createGitSyncPlugin({
    getRun: (id) => record.getState().runs[id],
    getAttempt: (id) => record.getState().attempts[id],
    getBareRepoPath: (_run: RunState) => opts.mirrorBare,
    getRemoteUrl: opts.remoteUrl !== undefined ? () => opts.remoteUrl ?? null : undefined,
    bundlesDir: opts.bundlesDir,
    dispatchEvent: (ev) => record.dispatch(ev),
    fetch: opts.fetch,
  });
  await pluginHost.load({
    manifest: plugin.manifest,
    setup: plugin.setup,
    settings: opts.settings,
    secrets: {
      get: async (k) => secretMap.get(k) ?? null,
      set: async (k, v) => {
        if (v === null) secretMap.delete(k);
        else secretMap.set(k, v);
      },
    },
  });
  const runId = opts.runId ?? "run-1";
  const campaignId = opts.campaignId ?? "matmul-cpu";
  await record.dispatch({
    type: "run.created",
    runId,
    campaignId,
    mode: "hill_climb",
    config: { mode: "hill_climb", live: false, gitPolicy: opts.gitPolicy },
  });
  const promote = async (attemptId: string, commitRef: string, summary: string, delta: number) => {
    await record.dispatch({
      type: "attempt.submitted",
      runId,
      laneId: "lane-1",
      attemptId,
      commitRef,
      summary,
    });
    const ev = {
      type: "attempt.promoted" as const,
      runId,
      attemptId,
      commitRef,
      metricDelta: delta,
      actor: ACTOR,
    };
    await record.dispatch(ev);
    await pluginHost.emitEvent(ev);
  };
  return { sql, record, door, pluginHost, secretMap, runId, campaignId, promote };
}

test("git-sync manifest and parseGitHubRepoSlug", () => {
  const parsed = parsePluginManifest(GIT_SYNC_MANIFEST);
  assert.equal(parsed.name, "git-sync");
  assert.equal(parsed.version, "1.0.0");
  assert.equal(parsed.license, "Apache-2.0");
  assert.equal(parsed.extensions["com.usethermite"].control, "./index.ts");

  assert.deepEqual(parseGitHubRepoSlug("https://github.com/acme/matmul"), {
    owner: "acme",
    repo: "matmul",
  });
  assert.deepEqual(parseGitHubRepoSlug("https://github.com/acme/matmul.git"), {
    owner: "acme",
    repo: "matmul",
  });
  assert.deepEqual(parseGitHubRepoSlug("git@github.com:acme/matmul.git"), {
    owner: "acme",
    repo: "matmul",
  });
  assert.deepEqual(parseGitHubRepoSlug("git@github.com:acme/matmul"), {
    owner: "acme",
    repo: "matmul",
  });
  assert.deepEqual(parseGitHubRepoSlug("ssh://git@github.com/acme/matmul.git"), {
    owner: "acme",
    repo: "matmul",
  });
  assert.deepEqual(parseGitHubRepoSlug("ssh://git@github.com:22/acme/matmul.js.git"), {
    owner: "acme",
    repo: "matmul.js",
  });
  assert.equal(parseGitHubRepoSlug("https://gitlab.com/acme/matmul.git"), null);
  assert.equal(parseGitHubRepoSlug("https://evil-github.com/acme/matmul.git"), null);
  assert.equal(parseGitHubRepoSlug("/tmp/origin.git"), null);
  assert.equal(parseGitHubRepoSlug("http://github.com/acme/matmul.git"), null);
});

test("onChampion push: fast-forward pushes to origin and rejects diverged remote without force", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitsync-push-"));
  const fix = await setupGitFixture(dir);
  const h = await createHarness({ mirrorBare: fix.mirrorBare, gitPolicy: { onChampion: "push" } });
  try {
    const sha1 = await addCommitToMirror(
      fix.workDir,
      fix.mirrorBare,
      "kernel.c",
      "int v = 2;\n",
      "tile loop",
    );
    await h.promote("att-1", sha1, "tile loop", -0.15);

    const branch = `thermite/${h.campaignId}/${h.runId}`;
    assert.equal(
      await runGit(["--git-dir", fix.originBare, "rev-parse", `refs/heads/${branch}`]),
      sha1,
    );
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.ok, true);
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.ref, `refs/heads/${branch}`);
    assert.equal(h.record.getState().attempts["att-1"]?.gitSync?.ok, true);

    // Diverge the remote branch independently so the next push is non-fast-forward.
    const divergedDir = path.join(dir, "diverged");
    await runGit(["clone", fix.originBare, divergedDir]);
    await runGit(["checkout", branch], divergedDir);
    await fs.writeFile(path.join(divergedDir, "other.txt"), "remote edit\n", "utf8");
    await runGit(["add", "other.txt"], divergedDir);
    await runGit(["commit", "-m", "remote diverge"], divergedDir);
    await runGit(["push", "origin", `HEAD:refs/heads/${branch}`], divergedDir);
    const divergedSha = await runGit(["rev-parse", "HEAD"], divergedDir);

    // Local commit on original base (not descending from divergedSha) must fail safely, never force-push!
    const sha2 = await addCommitToMirror(
      fix.workDir,
      fix.mirrorBare,
      "kernel.c",
      "int v = 3;\n",
      "unroll loop",
    );
    await h.promote("att-2", sha2, "unroll loop", -0.2);

    const sync = h.record.getState().runs[h.runId]?.lastGitSync;
    assert.equal(sync?.ok, false);
    assert.ok(sync?.error && sync.error.length > 0);
    assert.equal(
      await runGit(["--git-dir", fix.originBare, "rev-parse", `refs/heads/${branch}`]),
      divergedSha,
    );
  } finally {
    await h.sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("onChampion tag: pushes branch and annotated tags to origin", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitsync-tag-"));
  const fix = await setupGitFixture(dir);
  const h = await createHarness({ mirrorBare: fix.mirrorBare, gitPolicy: { onChampion: "tag" } });
  try {
    const sha1 = await addCommitToMirror(
      fix.workDir,
      fix.mirrorBare,
      "kernel.c",
      "int v = 10;\n",
      "simd pass 1",
    );
    await h.promote("att-1", sha1, "simd pass 1", -0.12);

    const tag1 = `thermite/${h.campaignId}/champ-1`;
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.ok, true);
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.ref, `refs/tags/${tag1}`);
    assert.equal(
      await runGit(["--git-dir", fix.originBare, "cat-file", "-t", `refs/tags/${tag1}`]),
      "tag",
    );
    assert.equal(
      await runGit(["--git-dir", fix.originBare, "rev-parse", `refs/tags/${tag1}^{commit}`]),
      sha1,
    );

    const sha2 = await addCommitToMirror(
      fix.workDir,
      fix.mirrorBare,
      "kernel.c",
      "int v = 11;\n",
      "simd pass 2",
    );
    await h.promote("att-2", sha2, "simd pass 2", -0.18);
    const tag2 = `thermite/${h.campaignId}/champ-2`;
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.ref, `refs/tags/${tag2}`);
    assert.equal(
      await runGit(["--git-dir", fix.originBare, "rev-parse", `refs/tags/${tag2}^{commit}`]),
      sha2,
    );
  } finally {
    await h.sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("onChampion pr: creates then updates GitHub PR, handles missing token and redacts secrets", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitsync-pr-"));
  const fix = await setupGitFixture(dir);
  const calls: Array<{
    method: string;
    url: string;
    headers: Headers;
    body?: Record<string, unknown>;
  }> = [];
  const openPrs: Array<{ number: number; html_url: string; title: string; body: string }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    calls.push({ method, url, headers, body });

    if (method === "GET") {
      return new Response(JSON.stringify(openPrs), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (method === "POST") {
      const pr = {
        number: 42,
        html_url: "https://github.com/acme/matmul/pull/42",
        title: String(body?.title ?? ""),
        body: String(body?.body ?? ""),
      };
      openPrs.push(pr);
      return new Response(JSON.stringify(pr), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    if (method === "PATCH") {
      const pr = openPrs[0];
      assert.ok(pr);
      pr.title = String(body?.title ?? pr.title);
      pr.body = String(body?.body ?? pr.body);
      return new Response(JSON.stringify(pr), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  const h = await createHarness({
    mirrorBare: fix.mirrorBare,
    gitPolicy: { onChampion: "pr", base: "main" },
    remoteUrl: "https://github.com/acme/matmul.git",
    fetch: mockFetch,
  });

  try {
    // 1. Missing github_token fails cleanly without calling GitHub API.
    const sha1 = await addCommitToMirror(
      fix.workDir,
      fix.mirrorBare,
      "kernel.c",
      "int v = 20;\n",
      "block 64x64",
    );
    await h.promote("att-1", sha1, "block 64x64", -0.25);
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.ok, false);
    assert.match(h.record.getState().runs[h.runId]?.lastGitSync?.error ?? "", /github_token/);
    assert.equal(calls.length, 0);

    // 2. With github_token set, creates PR (GET + POST) and pushes branch to local origin bare repo.
    const secretTok = "ghp_super_secret_unit_test_value_999";
    h.secretMap.set("github_token", secretTok);
    const configBefore = await fs.readFile(path.join(fix.mirrorBare, "config"), "utf8");
    const sync1 = await h.door.execute(
      "git-sync.sync_now",
      { runId: h.runId, attemptId: "att-1" },
      {
        principalId: "owner-1",
        grant: createGrantFromProfile({
          id: "g1",
          label: "owner",
          profile: "owner",
          grantedBy: "owner-1",
        }),
        nowMs: Date.now(),
      },
    );
    assert.deepEqual(sync1, {
      ok: true,
      ref: `refs/heads/thermite/${h.campaignId}/${h.runId}`,
      prUrl: "https://github.com/acme/matmul/pull/42",
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.method, "GET");
    assert.equal(calls[1]?.method, "POST");
    assert.equal(calls[0]?.headers.get("accept"), "application/vnd.github+json");
    assert.equal(calls[0]?.headers.get("authorization"), `Bearer ${secretTok}`);
    assert.equal(calls[0]?.headers.get("x-github-api-version"), "2022-11-28");
    assert.equal(calls[0]?.headers.get("user-agent"), "thermite-git-sync/1.0");
    assert.match(String(calls[1]?.body?.body ?? ""), /\| Metric delta \| `-0\.25` \|/);
    assert.equal(await fs.readFile(path.join(fix.mirrorBare, "config"), "utf8"), configBefore);

    // 3. Second champion finds existing open PR and updates it via PATCH (created: false).
    const sha2 = await addCommitToMirror(
      fix.workDir,
      fix.mirrorBare,
      "kernel.c",
      "int v = 21;\n",
      "block 128x128",
    );
    await h.promote("att-2", sha2, "block 128x128", -0.4);
    assert.equal(calls.length, 4);
    assert.equal(calls[2]?.method, "GET");
    assert.equal(calls[3]?.method, "PATCH");
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.ok, true);
    assert.equal(
      h.record.getState().runs[h.runId]?.lastGitSync?.prUrl,
      "https://github.com/acme/matmul/pull/42",
    );

    // 4. Direct syncGitHubPullRequest contract check (created: true -> created: false) + token redaction on error.
    const freshPrs: Array<{ number: number; html_url: string }> = [];
    const directFetch: typeof fetch = async (_u, init) => {
      const m = (init?.method ?? "GET").toUpperCase();
      if (m === "GET") return new Response(JSON.stringify(freshPrs), { status: 200 });
      if (m === "POST") {
        const p = { number: 7, html_url: "https://github.com/acme/matmul/pull/7" };
        freshPrs.push(p);
        return new Response(JSON.stringify(p), { status: 201 });
      }
      return new Response(JSON.stringify(freshPrs[0]), { status: 200 });
    };
    const r1 = await syncGitHubPullRequest({
      remoteUrl: "git@github.com:acme/matmul.git",
      head: "feat-1",
      base: "main",
      title: "First",
      body: "Body 1",
      token: secretTok,
      fetch: directFetch,
    });
    assert.deepEqual(r1, {
      prNumber: 7,
      prUrl: "https://github.com/acme/matmul/pull/7",
      created: true,
    });
    const r2 = await syncGitHubPullRequest({
      remoteUrl: "git@github.com:acme/matmul.git",
      head: "feat-1",
      base: "main",
      title: "Second",
      body: "Body 2",
      token: secretTok,
      fetch: directFetch,
    });
    assert.deepEqual(r2, {
      prNumber: 7,
      prUrl: "https://github.com/acme/matmul/pull/7",
      created: false,
    });

    await assert.rejects(
      () =>
        syncGitHubPullRequest({
          remoteUrl: "https://github.com/acme/matmul.git",
          head: "feat-1",
          base: "main",
          title: "Fail",
          body: "Body",
          token: secretTok,
          fetch: async () =>
            new Response(JSON.stringify({ message: `bad auth ${secretTok}` }), { status: 401 }),
        }),
      (err) =>
        isThermiteError(err) &&
        !err.message.includes(secretTok) &&
        err.message.includes("[redacted]"),
    );
  } finally {
    await h.sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("onChampion none, incremental pull bundles, ref safety, and Door capability enforcement", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitsync-pull-"));
  const fix = await setupGitFixture(dir);
  const bundlesDir = path.join(dir, "bundles");
  const h = await createHarness({
    mirrorBare: fix.mirrorBare,
    gitPolicy: { onChampion: "none" },
    bundlesDir,
  });
  try {
    const branch = `thermite/${h.campaignId}/${h.runId}`;
    const sha1 = await addCommitToMirror(
      fix.workDir,
      fix.mirrorBare,
      "weights.txt",
      "0123456789abcdef\n".repeat(300),
      "champ 1",
    );
    await h.promote("att-1", sha1, "champ 1", -0.1);

    // Local bare mirror ref updated, origin bare repo untouched!
    assert.equal(
      await runGit(["--git-dir", fix.mirrorBare, "rev-parse", `refs/heads/${branch}`]),
      sha1,
    );
    await assert.rejects(() =>
      runGit(["--git-dir", fix.originBare, "rev-parse", `refs/heads/${branch}`]),
    );
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.ok, true);

    // Initial full bundle -> apply into a separate local repo.
    const consumerDir = path.join(dir, "consumer");
    await runGit(["init", "--initial-branch=main", consumerDir]);
    const bundle1Path = path.join(dir, "bundles", "pull-1.bundle");
    const b1 = await createIncrementalBundle({
      bareRepoPath: fix.mirrorBare,
      targetCommit: sha1,
      refName: branch,
      outputPath: bundle1Path,
    });
    assert.equal(b1.incremental, false);
    assert.equal(b1.commit, sha1);
    assert.ok(b1.bytes > 0);
    const p1 = await applyIncrementalPull({
      targetRepoDir: consumerDir,
      bundlePath: b1.bundlePath,
      branchName: branch,
    });
    assert.deepEqual(p1, { commit: sha1, branch });
    assert.equal(await runGit(["rev-parse", `refs/heads/${branch}`], consumerDir), sha1);

    // Second small commit -> incremental bundle via Door action git-sync.pull_bundle is smaller!
    const sha2 = await addCommitToMirror(
      fix.workDir,
      fix.mirrorBare,
      "note.txt",
      "tiny delta\n",
      "champ 2",
    );
    await h.promote("att-2", sha2, "champ 2", -0.22);

    const bundle2Path = path.join(dir, "bundles", "pull-2.bundle");
    const viewerGrant = createGrantFromProfile({
      id: "g-view",
      label: "viewer",
      profile: "viewer",
      grantedBy: "owner-1",
    });
    const readGrant: PolicyGrant = {
      id: "g-read",
      label: "git-reader",
      principalKind: "operator_token",
      capabilities: ["git-sync:read"],
      grantedBy: "owner-1",
    };
    const writeGrant: PolicyGrant = {
      id: "g-write",
      label: "git-writer",
      principalKind: "operator_token",
      capabilities: ["git-sync:write"],
      grantedBy: "owner-1",
    };

    // Viewer lacks git-sync:write and git-sync:read.
    await assert.rejects(
      () =>
        h.door.execute(
          "git-sync.sync_now",
          { runId: h.runId },
          { principalId: "v1", grant: viewerGrant, nowMs: Date.now() },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () =>
        h.door.execute(
          "git-sync.pull_bundle",
          { runId: h.runId, sinceCommit: sha1, outputPath: bundle2Path },
          { principalId: "v1", grant: viewerGrant, nowMs: Date.now() },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // git-sync:write succeeds on sync_now.
    const syncRes = (await h.door.execute(
      "git-sync.sync_now",
      { runId: h.runId },
      { principalId: "w1", grant: writeGrant, nowMs: Date.now() },
    )) as { ok: boolean; ref?: string };
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.ref, `refs/heads/${branch}`);

    // git-sync:read succeeds on pull_bundle and produces a smaller incremental bundle!
    const b2 = (await h.door.execute(
      "git-sync.pull_bundle",
      { runId: h.runId, sinceCommit: sha1, outputPath: bundle2Path },
      { principalId: "r1", grant: readGrant, nowMs: Date.now() },
    )) as { bundlePath: string; commit: string; incremental: boolean; bytes: number };
    assert.equal(b2.incremental, true);
    assert.equal(b2.commit, sha2);
    assert.ok(
      b2.bytes > 0 && b2.bytes < b1.bytes,
      `expected incremental ${b2.bytes} < full ${b1.bytes}`,
    );

    const p2 = await applyIncrementalPull({
      targetRepoDir: consumerDir,
      bundlePath: b2.bundlePath,
      branchName: branch,
    });
    assert.deepEqual(p2, { commit: sha2, branch });
    assert.equal(await runGit(["rev-parse", `refs/heads/${branch}`], consumerDir), sha2);

    // applyIncrementalPull refuses non-fast-forward on a diverged local branch (never --force!).
    await runGit(["checkout", branch], consumerDir);
    await fs.writeFile(path.join(consumerDir, "local-diverge.txt"), "local\n", "utf8");
    await runGit(["add", "local-diverge.txt"], consumerDir);
    await runGit(["commit", "-m", "local diverge"], consumerDir);
    const localDivergedSha = await runGit(["rev-parse", "HEAD"], consumerDir);
    await runGit(["checkout", "--detach", localDivergedSha], consumerDir);
    await assert.rejects(
      () =>
        applyIncrementalPull({
          targetRepoDir: consumerDir,
          bundlePath: b1.bundlePath,
          branchName: branch,
        }),
      (err) => isThermiteError(err),
    );
    assert.equal(
      await runGit(["rev-parse", `refs/heads/${branch}`], consumerDir),
      localDivergedSha,
    );

    // Rejects unsafe ref/branch names (incl. standalone "@" and any "+" prefix/embedded).
    for (const bad of [
      "-flag",
      "a..b",
      "a b",
      "a~1",
      "a^2",
      "a:b",
      "a\0b",
      "@",
      "+main",
      "+refs/heads/main",
      "refs/heads/+main",
      "feat+1",
    ]) {
      await assert.rejects(
        () =>
          createIncrementalBundle({
            bareRepoPath: fix.mirrorBare,
            targetCommit: sha2,
            refName: bad,
            outputPath: bundle2Path,
          }),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
    }

    // Verify t.provide({ syncChampion, pullRun }) works via dependent plugin need("git-sync").
    let providedApi: GitSyncProvidedApi | null = null;
    await h.pluginHost.load({
      manifest: {
        name: "probe-dep",
        version: "1.0.0",
        description: "Probe git-sync provided API",
        extensions: {
          "com.usethermite": { minThermite: "1.0.0", needs: { "git-sync": "^1.0.0" } },
        },
      },
      setup(t) {
        providedApi = t.need<GitSyncProvidedApi>("git-sync");
      },
    });
    assert.ok(
      providedApi && typeof (providedApi as GitSyncProvidedApi).syncChampion === "function",
    );
    assert.ok(providedApi && typeof (providedApi as GitSyncProvidedApi).pullRun === "function");
  } finally {
    await h.sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("https auth uses origin-scoped GIT_CONFIG_* env, scrubs URL creds/secrets, and validates remote", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitsync-https-"));
  const fix = await setupGitFixture(dir);
  const tok = "secret/tok+with=chars_xyz123";
  const b64 = Buffer.from(`x-access-token:${tok}`, "utf8").toString("base64");

  // Origin-scoped GIT_CONFIG_* env (strips URL userinfo, skips non-https).
  const env = buildHttpsAuthEnv("https://user:pw@github.com/acme/matmul.git", tok);
  assert.deepEqual(env, {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com.extraHeader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${b64}`,
  });
  assert.deepEqual(buildHttpsAuthEnv("http://127.0.0.1:8080/acme/matmul.git", tok), {});

  // scrubStrings strips embedded URL credentials, raw secret, and URL-encoded secret.
  const scrubbed = scrubStrings(
    `push https://alice:s3cr3t@example.com/a.git fail ${tok} ${encodeURIComponent(tok)}`,
    [tok],
  );
  assert.ok(!scrubbed.includes("alice:s3cr3t") && scrubbed.includes("https://***@example.com"));
  assert.ok(!scrubbed.includes(tok) && !scrubbed.includes(encodeURIComponent(tok)));

  const h = await createHarness({
    mirrorBare: fix.mirrorBare,
    gitPolicy: { onChampion: "push" },
    remoteUrl: "https://alice:pw99@127.0.0.1:1/acme/matmul.git",
    secrets: { git_token: tok },
  });
  try {
    const cfgBefore = await fs.readFile(path.join(fix.mirrorBare, "config"), "utf8");
    const sha = await addCommitToMirror(
      fix.workDir,
      fix.mirrorBare,
      "kernel.c",
      "int z = 1;\n",
      "https test",
    );
    await h.promote("att-https", sha, "https test", -0.05);
    const sync = h.record.getState().runs[h.runId]?.lastGitSync;
    assert.equal(sync?.ok, false);
    assert.ok(sync?.error && !sync.error.includes(tok) && !sync.error.includes(b64));
    assert.ok(!sync.error.includes("alice:pw99"));
    assert.equal(await fs.readFile(path.join(fix.mirrorBare, "config"), "utf8"), cfgBefore);
  } finally {
    await h.sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }

  // Invalid remote setting starting with "-" fails closed before running git remote get-url.
  const dir2 = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitsync-badrem-"));
  const fix2 = await setupGitFixture(dir2);
  const h2 = await createHarness({
    mirrorBare: fix2.mirrorBare,
    gitPolicy: { onChampion: "push" },
    settings: { remote: "--upload-pack=evil" },
  });
  try {
    const sha = await addCommitToMirror(fix2.workDir, fix2.mirrorBare, "a.c", "int x=1;\n", "m");
    await h2.promote("att-bad", sha, "m", -0.1);
    const sync = h2.record.getState().runs[h2.runId]?.lastGitSync;
    assert.equal(sync?.ok, false);
    assert.match(sync?.error ?? "", /Invalid git remote/);
  } finally {
    await h2.sql.end();
    await fs.rm(dir2, { recursive: true, force: true });
  }
});

test("pull_bundle confines outputPath inside bundlesDir (fail-closed) and never mutates bare refs", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitsync-confine-"));
  const fix = await setupGitFixture(dir);
  const outsideDir = path.join(dir, "outside");
  const bundlesDir = path.join(dir, "bundles");
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.mkdir(bundlesDir, { recursive: true });
  const victim = path.join(outsideDir, "victim.txt");
  await fs.writeFile(victim, "untouched\n", "utf8");
  const readGrant: PolicyGrant = {
    id: "g-read",
    label: "reader",
    principalKind: "operator_token",
    capabilities: ["git-sync:read"],
    grantedBy: "owner-1",
  };
  const auth = () => ({ principalId: "r1", grant: readGrant, nowMs: Date.now() });

  // 1. Unconfigured bundlesDir fails closed with FORBIDDEN.
  const hNoDir = await createHarness({
    mirrorBare: fix.mirrorBare,
    gitPolicy: { onChampion: "none" },
  });
  try {
    await assert.rejects(
      () =>
        hNoDir.door.execute(
          "git-sync.pull_bundle",
          { runId: hNoDir.runId, outputPath: "out.bundle" },
          auth(),
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
  } finally {
    await hNoDir.sql.end();
  }

  // 2. Configured via settings.bundlesDir: blocks .., outside abs path, symlink dir & symlink file.
  const h = await createHarness({
    mirrorBare: fix.mirrorBare,
    gitPolicy: { onChampion: "none", branch: "custom-readonly" },
    settings: { bundlesDir },
  });
  try {
    const sha1 = await addCommitToMirror(
      fix.workDir,
      fix.mirrorBare,
      "k.c",
      "int a = 1;\n".repeat(200),
      "c1",
    );
    const sha2 = await addCommitToMirror(fix.workDir, fix.mirrorBare, "k.c", "int a = 2;\n", "c2");
    // Point refs/heads/custom-readonly to baseSha BEFORE reading — pull must NOT overwrite it!
    await runGit([
      "--git-dir",
      fix.mirrorBare,
      "update-ref",
      "refs/heads/custom-readonly",
      fix.baseSha,
    ]);
    await h.record.dispatch({
      type: "attempt.submitted",
      runId: h.runId,
      laneId: "lane-1",
      attemptId: "att-1",
      commitRef: sha1,
      summary: "c1",
    });
    await h.record.dispatch({
      type: "attempt.promoted",
      runId: h.runId,
      attemptId: "att-1",
      commitRef: sha1,
      metricDelta: -0.1,
      actor: ACTOR,
    });

    await fs.symlink(outsideDir, path.join(bundlesDir, "link-dir"));
    await fs.symlink(victim, path.join(bundlesDir, "link-file.bundle"));
    await fs.symlink(
      path.join(outsideDir, "dangling.bundle"),
      path.join(bundlesDir, "dangling.bundle"),
    );

    for (const badPath of [
      "../outside/victim.txt",
      victim,
      path.join(bundlesDir, "..", "outside", "victim.txt"),
      "link-dir/victim.txt",
      "link-file.bundle",
      "dangling.bundle",
      bundlesDir,
    ]) {
      await assert.rejects(
        () =>
          h.door.execute("git-sync.pull_bundle", { runId: h.runId, outputPath: badPath }, auth()),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        `expected FORBIDDEN for ${badPath}`,
      );
    }
    assert.equal(await fs.readFile(victim, "utf8"), "untouched\n");

    // 3. Relative outputPath inside bundlesDir succeeds AND leaves refs/heads/custom-readonly untouched!
    const b1 = (await h.door.execute(
      "git-sync.pull_bundle",
      { runId: h.runId, outputPath: "sub/pull-1.bundle" },
      auth(),
    )) as { bundlePath: string; commit: string; incremental: boolean; bytes: number };
    assert.equal(b1.commit, sha1);
    assert.equal(b1.incremental, false);
    assert.equal(
      await runGit(["--git-dir", fix.mirrorBare, "rev-parse", "refs/heads/custom-readonly"]),
      fix.baseSha,
    );

    // Promote sha2 without running syncChampion -> incremental bundle still works read-only!
    await h.record.dispatch({
      type: "attempt.submitted",
      runId: h.runId,
      laneId: "lane-1",
      attemptId: "att-2",
      commitRef: sha2,
      summary: "c2",
    });
    await h.record.dispatch({
      type: "attempt.promoted",
      runId: h.runId,
      attemptId: "att-2",
      commitRef: sha2,
      metricDelta: -0.2,
      actor: ACTOR,
    });
    const b2 = (await h.door.execute(
      "git-sync.pull_bundle",
      { runId: h.runId, sinceCommit: sha1, outputPath: "sub/pull-2.bundle" },
      auth(),
    )) as { bundlePath: string; commit: string; incremental: boolean; bytes: number };
    assert.equal(b2.commit, sha2);
    assert.equal(b2.incremental, true);
    assert.equal(
      await runGit(["--git-dir", fix.mirrorBare, "rev-parse", "refs/heads/custom-readonly"]),
      fix.baseSha,
    );

    // Both read-only bundles round-trip cleanly via applyIncrementalPull!
    const consumer = path.join(dir, "consumer");
    await runGit(["init", "--initial-branch=main", consumer]);
    assert.deepEqual(
      await applyIncrementalPull({
        targetRepoDir: consumer,
        bundlePath: b1.bundlePath,
        branchName: "custom-readonly",
      }),
      { commit: sha1, branch: "custom-readonly" },
    );
    assert.deepEqual(
      await applyIncrementalPull({
        targetRepoDir: consumer,
        bundlePath: b2.bundlePath,
        branchName: "custom-readonly",
      }),
      { commit: sha2, branch: "custom-readonly" },
    );
  } finally {
    await h.sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
