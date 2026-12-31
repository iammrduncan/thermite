import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createDoorExecutor } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import type { GitChampionPolicy, RunState } from "@thermite/core/machine";
import { createPluginHost, parsePluginManifest } from "@thermite/core/plugin";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import { createSystemClock, createTaskScope } from "../src/lib/task-scope.ts";
import {
  applyIncrementalPull,
  buildAllowedHttpsAuthEnv,
  buildHttpsAuthEnv,
  createGitSyncPlugin,
  createIncrementalBundle,
  GIT_SYNC_MANIFEST,
  type GitSyncProvidedApi,
  parseAllowedHosts,
  parseGiteaRepoSlug,
  parseGitHubRepoSlug,
  parseGitLabRepoPath,
  scrubStrings,
  syncGiteaPullRequest,
  syncGitHubPullRequest,
  syncGitLabMergeRequest,
} from "../src/plugins/git-sync/index.ts";
import { createControlRecord, createEffectRouter, migrateControlDb } from "../src/record/index.ts";
import { bootControlRuntime } from "../src/runtime.ts";
import { createTestBus } from "./helpers/bus-test.ts";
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
  let gitSyncApi: GitSyncProvidedApi | null = null;
  const scope = createTaskScope({ label: "git-sync-test" });
  const router = createEffectRouter({
    clock: createSystemClock(),
    rootScope: scope,
    runGitSync: async (ef, st) => {
      if (!gitSyncApi) return;
      const att = st.attempts[ef.attemptId];
      const metricDelta = att?.metricDelta ?? att?.verdict?.metricDelta;
      await gitSyncApi.syncChampion({
        runId: ef.runId,
        attemptId: ef.attemptId,
        commitRef: ef.commitRef,
        ...(metricDelta !== undefined ? { metricDelta } : {}),
      });
    },
  });
  const record = await createControlRecord({
    sql,
    executeEffect: (ef, st) => router.execute(ef, st),
  });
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
    onReady: (api) => {
      gitSyncApi = api;
    },
  });
  await pluginHost.load({
    manifest: plugin.manifest,
    setup: plugin.setup,
    settings: { allowLocalPush: "true", ...opts.settings },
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
    await record.dispatch({
      type: "attempt.judged",
      runId,
      attemptId,
      judgePlugin: "thermite-stat-judge",
      judgeVersion: "1.0.0",
      verdict: { outcome: "improve", metricDelta: delta, summary },
    });
    await record.dispatch({
      type: "advisor.completed",
      runId,
      role: "auditor",
      targetId: attemptId,
      finding: { kind: "clean", summary: "clean" },
    });
    const ev = {
      type: "attempt.promoted" as const,
      runId,
      attemptId,
      commitRef,
      metricDelta: delta,
      actor: ACTOR,
    };
    const res = await record.dispatch(ev);
    await router.drain();
    if (!res.effects.some((ef) => ef.kind === "sync_git") && gitSyncApi) {
      await gitSyncApi.syncChampion({ runId, attemptId, commitRef, metricDelta: delta });
    }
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
      type: "attempt.judged",
      runId: h.runId,
      attemptId: "att-1",
      judgePlugin: "thermite-stat-judge",
      judgeVersion: "1.0.0",
      verdict: { outcome: "improve", metricDelta: -0.1, summary: "c1" },
    });
    await h.record.dispatch({
      type: "advisor.completed",
      runId: h.runId,
      role: "auditor",
      targetId: "att-1",
      finding: { kind: "clean", summary: "clean" },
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
      type: "attempt.judged",
      runId: h.runId,
      attemptId: "att-2",
      judgePlugin: "thermite-stat-judge",
      judgeVersion: "1.0.0",
      verdict: { outcome: "improve", metricDelta: -0.2, summary: "c2" },
    });
    await h.record.dispatch({
      type: "advisor.completed",
      runId: h.runId,
      role: "auditor",
      targetId: "att-2",
      finding: { kind: "clean", summary: "clean" },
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

async function startMockHttpServer(
  handler: (
    req: http.IncomingMessage,
    bodyText: string,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{ server: http.Server; baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      void Promise.resolve(handler(req, bodyText, res)).catch((err) => {
        res.statusCode = 500;
        res.end(err instanceof Error ? err.message : String(err));
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  return { server, baseUrl: `http://127.0.0.1:${addr.port}`, close };
}

test("parseGitLabRepoPath, parseGiteaRepoSlug, and GitLab oauth2 HTTPS auth env", () => {
  assert.deepEqual(parseGitLabRepoPath("https://gitlab.com/group/repo"), {
    origin: "https://gitlab.com",
    host: "gitlab.com",
    projectPath: "group/repo",
    encodedProjectPath: "group%2Frepo",
  });
  assert.deepEqual(parseGitLabRepoPath("https://gitlab.com/group/repo.git"), {
    origin: "https://gitlab.com",
    host: "gitlab.com",
    projectPath: "group/repo",
    encodedProjectPath: "group%2Frepo",
  });
  assert.deepEqual(parseGitLabRepoPath("git@gitlab.com:group/sub/repo.git"), {
    origin: "https://gitlab.com",
    host: "gitlab.com",
    projectPath: "group/sub/repo",
    encodedProjectPath: "group%2Fsub%2Frepo",
  });
  assert.deepEqual(
    parseGitLabRepoPath("ssh://git@gitlab.example.com:2222/team/sub/deep/repo.git"),
    {
      origin: "https://gitlab.example.com",
      host: "gitlab.example.com",
      projectPath: "team/sub/deep/repo",
      encodedProjectPath: "team%2Fsub%2Fdeep%2Frepo",
    },
  );
  assert.deepEqual(parseGitLabRepoPath("https://gitlab.example.com:8443/team/sub/repo.git"), {
    origin: "https://gitlab.example.com:8443",
    host: "gitlab.example.com",
    projectPath: "team/sub/repo",
    encodedProjectPath: "team%2Fsub%2Frepo",
  });
  assert.ok(
    parseGitLabRepoPath("git@gitlab.example.com:team/repo.git", ["gitlab.example.com"]) !== null,
  );
  assert.equal(parseGitLabRepoPath("git@gitlab.com:team/repo.git", ["gitlab.example.com"]), null);
  assert.equal(parseGitLabRepoPath("git@gitlab.com:team/repo.git", []), null);
  assert.equal(parseGitLabRepoPath("/tmp/origin.git"), null);
  assert.equal(parseGitLabRepoPath("https://gitlab.com/only-one"), null);
  assert.equal(parseGitLabRepoPath("https://gitlab.com/team/../escape.git"), null);
  assert.equal(parseGitLabRepoPath("https://gitlab.com/team//repo.git"), null);
  assert.equal(parseGitLabRepoPath("http://gitlab.com/group/repo.git"), null);
  assert.equal(parseGitLabRepoPath("git://gitlab.com/group/repo.git"), null);
  assert.equal(parseGitLabRepoPath("https://gitlab.com/group/repo.git?ref=main"), null);

  assert.deepEqual(parseGiteaRepoSlug("https://gitea.example.com/owner/repo"), {
    origin: "https://gitea.example.com",
    host: "gitea.example.com",
    owner: "owner",
    repo: "repo",
  });
  assert.deepEqual(parseGiteaRepoSlug("https://gitea.example.com:3000/owner/repo.git"), {
    origin: "https://gitea.example.com:3000",
    host: "gitea.example.com",
    owner: "owner",
    repo: "repo",
  });
  assert.deepEqual(parseGiteaRepoSlug("git@codeberg.org:owner/repo.git"), {
    origin: "https://codeberg.org",
    host: "codeberg.org",
    owner: "owner",
    repo: "repo",
  });
  assert.deepEqual(parseGiteaRepoSlug("ssh://git@gitea.example.com:2222/owner/repo.git"), {
    origin: "https://gitea.example.com",
    host: "gitea.example.com",
    owner: "owner",
    repo: "repo",
  });
  assert.equal(parseGiteaRepoSlug("https://gitea.example.com/group/sub/repo.git"), null);
  assert.equal(parseGiteaRepoSlug("/tmp/origin.git"), null);
  assert.equal(parseGiteaRepoSlug("http://codeberg.org/owner/repo.git"), null);
  assert.equal(parseGiteaRepoSlug("git://gitea.example.com/owner/repo.git"), null);
  assert.equal(parseGiteaRepoSlug("https://gitea.example.com/owner/../repo.git"), null);

  const redact: string[] = [];
  const glTok = "test-gitlab-token-123";
  const glB64 = Buffer.from(`oauth2:${glTok}`, "utf8").toString("base64");
  assert.deepEqual(
    buildHttpsAuthEnv("https://gitlab.example.com/team/sub/repo.git", glTok, redact, "oauth2"),
    {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://gitlab.example.com.extraHeader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${glB64}`,
    },
  );
  assert.deepEqual(redact, [glTok, glB64]);
});

test("onChampion pr (GitLab): creates then updates MR via real local HTTP mock server with subgroup %2F encoding", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitsync-gitlab-"));
  const fix = await setupGitFixture(dir);
  const glTok = "test-gitlab-token-123";
  const expectedPrefix = "/api/v4/projects/team%2Fsub%2Fdeep%2Fmatmul/merge_requests";
  const requests: Array<{
    method: string;
    rawUrl: string;
    privateToken: string | undefined;
    body?: Record<string, unknown>;
  }> = [];
  const openMrs: Array<{
    iid: number;
    web_url: string;
    source_branch: string;
    target_branch: string;
    title: string;
    description: string;
  }> = [];

  const mock = await startMockHttpServer((req, bodyText, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "";
    const tokenHeader =
      typeof req.headers["private-token"] === "string" ? req.headers["private-token"] : undefined;
    const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : undefined;
    requests.push({ method, rawUrl, privateToken: tokenHeader, body });

    if (tokenHeader !== glTok) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "401 Unauthorized" }));
      return;
    }

    const [pathPart = "", queryPart = ""] = rawUrl.split("?");
    const params = new URLSearchParams(queryPart);
    if (method === "GET" && pathPart === expectedPrefix) {
      const src = params.get("source_branch");
      const tgt = params.get("target_branch");
      const state = params.get("state");
      const matched =
        state === "opened"
          ? openMrs.filter((m) => m.source_branch === src && m.target_branch === tgt)
          : [];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(matched));
      return;
    }
    if (method === "POST" && pathPart === expectedPrefix) {
      const mr = {
        iid: 17,
        web_url: "https://git.corp.example/team/sub/deep/matmul/-/merge_requests/17",
        source_branch: String(body?.source_branch ?? ""),
        target_branch: String(body?.target_branch ?? ""),
        title: String(body?.title ?? ""),
        description: String(body?.description ?? ""),
      };
      openMrs.push(mr);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify(mr));
      return;
    }
    if (method === "PUT" && pathPart === `${expectedPrefix}/17`) {
      const mr = openMrs.find((m) => m.iid === 17);
      assert.ok(mr);
      mr.title = String(body?.title ?? mr.title);
      mr.description = String(body?.description ?? mr.description);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(mr));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "not found" }));
  });

  const h = await createHarness({
    mirrorBare: fix.mirrorBare,
    gitPolicy: { onChampion: "pr", base: "main" },
    remoteUrl: "ssh://git@git.corp.example:2222/team/sub/deep/matmul.git",
    settings: { gitlabApiBase: `${mock.baseUrl}/api/v4`, allowedHosts: "git.corp.example" },
  });

  try {
    // 1. Missing gitlab_token fails cleanly before making any HTTP call.
    const sha1 = await addCommitToMirror(
      fix.workDir,
      fix.mirrorBare,
      "kernel.c",
      "int v = 30;\n",
      "gitlab pass 1",
    );
    await h.promote("att-gl-1", sha1, "gitlab pass 1", -0.19);
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.ok, false);
    assert.match(h.record.getState().runs[h.runId]?.lastGitSync?.error ?? "", /gitlab_token/);
    assert.equal(requests.length, 0);

    // 2. With gitlab_token set, creates MR (GET + POST) and emits git.sync_finished with prUrl.
    h.secretMap.set("gitlab_token", glTok);
    const sync1 = await h.door.execute(
      "git-sync.sync_now",
      { runId: h.runId, attemptId: "att-gl-1" },
      {
        principalId: "owner-1",
        grant: createGrantFromProfile({
          id: "g-gl-1",
          label: "owner",
          profile: "owner",
          grantedBy: "owner-1",
        }),
        nowMs: Date.now(),
      },
    );
    const expectedMrUrl = "https://git.corp.example/team/sub/deep/matmul/-/merge_requests/17";
    assert.deepEqual(sync1, {
      ok: true,
      ref: `refs/heads/thermite/${h.campaignId}/${h.runId}`,
      prUrl: expectedMrUrl,
    });
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.ok, true);
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.prUrl, expectedMrUrl);
    assert.equal(h.record.getState().attempts["att-gl-1"]?.gitSync?.prUrl, expectedMrUrl);
    assert.equal(
      await runGit([
        "--git-dir",
        fix.originBare,
        "rev-parse",
        `refs/heads/thermite/${h.campaignId}/${h.runId}`,
      ]),
      sha1,
    );
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.method, "GET");
    assert.ok(requests[0]?.rawUrl.startsWith(`${expectedPrefix}?`));
    assert.equal(requests[0]?.privateToken, glTok);
    assert.equal(requests[1]?.method, "POST");
    assert.equal(requests[1]?.rawUrl, expectedPrefix);
    assert.equal(requests[1]?.body?.source_branch, `thermite/${h.campaignId}/${h.runId}`);
    assert.equal(requests[1]?.body?.target_branch, "main");
    assert.match(String(requests[1]?.body?.description ?? ""), /\| Metric delta \| `-0\.19` \|/);

    // 3. Second champion finds open MR #17 and updates it idempotently via PUT.
    const sha2 = await addCommitToMirror(
      fix.workDir,
      fix.mirrorBare,
      "kernel.c",
      "int v = 31;\n",
      "gitlab pass 2",
    );
    await h.promote("att-gl-2", sha2, "gitlab pass 2", -0.35);
    assert.equal(requests.length, 4);
    assert.equal(requests[2]?.method, "GET");
    assert.equal(requests[3]?.method, "PUT");
    assert.equal(requests[3]?.rawUrl, `${expectedPrefix}/17`);
    assert.match(String(requests[3]?.body?.title ?? ""), /gitlab pass 2/);
    assert.match(String(requests[3]?.body?.description ?? ""), /\| Metric delta \| `-0\.35` \|/);
    assert.equal(openMrs.length, 1);
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.ok, true);
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.prUrl, expectedMrUrl);

    // 4. Direct syncGitLabMergeRequest verifies return shape (created: false on existing MR).
    const directRes = await syncGitLabMergeRequest({
      remoteUrl: "https://git.corp.example/team/sub/deep/matmul.git",
      head: `thermite/${h.campaignId}/${h.runId}`,
      base: "main",
      title: "Direct update",
      body: "Updated body",
      token: glTok,
      apiBase: `${mock.baseUrl}/api/v4`,
    });
    assert.deepEqual(directRes, { prUrl: expectedMrUrl, number: 17, created: false });
  } finally {
    await mock.close();
    await h.sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("onChampion pr (Gitea/Forgejo): creates then updates PR via real local HTTP mock server with codeberg.org auto-detect", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitsync-gitea-"));
  const fix = await setupGitFixture(dir);
  const gtTok = "test-gitea-token-123";
  const expectedPath = "/api/v1/repos/acme/matmul/pulls";
  const requests: Array<{
    method: string;
    rawUrl: string;
    authorization: string | undefined;
    body?: Record<string, unknown>;
  }> = [];
  const openPrs: Array<{
    number: number;
    html_url: string;
    head: { ref: string; repo?: { full_name: string } | null };
    base: { ref: string; repo?: { full_name: string } | null };
    title: string;
    body: string;
  }> = [
    {
      number: 5,
      html_url: "https://codeberg.org/acme/matmul/pulls/5",
      head: { ref: "unrelated-feature", repo: { full_name: "acme/matmul" } },
      base: { ref: "main", repo: { full_name: "acme/matmul" } },
      title: "Unrelated PR",
      body: "Ignore me",
    },
    {
      number: 77,
      html_url: "https://codeberg.org/acme/matmul/pulls/77",
      head: { ref: "thermite/matmul-cpu/run-1", repo: { full_name: "attacker/matmul" } },
      base: { ref: "main", repo: { full_name: "acme/matmul" } },
      title: "Fork PR with colliding branch",
      body: "Must never be overwritten",
    },
  ];

  const mock = await startMockHttpServer((req, bodyText, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "";
    const authHeader =
      typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : undefined;
    requests.push({ method, rawUrl, authorization: authHeader, body });

    if (authHeader !== `token ${gtTok}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Unauthorized" }));
      return;
    }
    const [pathPart = "", queryPart = ""] = rawUrl.split("?");
    if (method === "GET" && pathPart === expectedPath) {
      const params = new URLSearchParams(queryPart);
      assert.equal(params.get("state"), "open");
      assert.equal(params.get("limit"), "50");
      assert.equal(params.get("page"), "1");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(openPrs));
      return;
    }
    if (method === "POST" && pathPart === expectedPath) {
      const pr = {
        number: 9,
        html_url: "https://codeberg.org/acme/matmul/pulls/9",
        head: { ref: String(body?.head ?? ""), repo: { full_name: "acme/matmul" } },
        base: { ref: String(body?.base ?? ""), repo: { full_name: "acme/matmul" } },
        title: String(body?.title ?? ""),
        body: String(body?.body ?? ""),
      };
      openPrs.push(pr);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify(pr));
      return;
    }
    if (method === "PATCH" && pathPart === `${expectedPath}/9`) {
      const pr = openPrs.find((p) => p.number === 9);
      assert.ok(pr);
      pr.title = String(body?.title ?? pr.title);
      pr.body = String(body?.body ?? pr.body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(pr));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "not found" }));
  });

  const h = await createHarness({
    mirrorBare: fix.mirrorBare,
    gitPolicy: { onChampion: "pr", base: "main" },
    remoteUrl: "git@codeberg.org:acme/matmul.git",
    settings: { giteaApiBase: `${mock.baseUrl}/api/v1` },
  });

  try {
    // 1. Missing gitea_token fails cleanly before making any HTTP call.
    const sha1 = await addCommitToMirror(
      fix.workDir,
      fix.mirrorBare,
      "kernel.c",
      "int v = 40;\n",
      "gitea pass 1",
    );
    await h.promote("att-gt-1", sha1, "gitea pass 1", -0.22);
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.ok, false);
    assert.match(h.record.getState().runs[h.runId]?.lastGitSync?.error ?? "", /gitea_token/);
    assert.equal(requests.length, 0);

    // 2. With gitea_token set, ignores unrelated PR #5, creates PR #9 (GET + POST), emits git.sync_finished.
    h.secretMap.set("gitea_token", gtTok);
    const sync1 = await h.door.execute(
      "git-sync.sync_now",
      { runId: h.runId, attemptId: "att-gt-1" },
      {
        principalId: "owner-1",
        grant: createGrantFromProfile({
          id: "g-gt-1",
          label: "owner",
          profile: "owner",
          grantedBy: "owner-1",
        }),
        nowMs: Date.now(),
      },
    );
    const expectedPrUrl = "https://codeberg.org/acme/matmul/pulls/9";
    assert.deepEqual(sync1, {
      ok: true,
      ref: `refs/heads/thermite/${h.campaignId}/${h.runId}`,
      prUrl: expectedPrUrl,
    });
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.ok, true);
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.prUrl, expectedPrUrl);
    assert.equal(h.record.getState().attempts["att-gt-1"]?.gitSync?.prUrl, expectedPrUrl);
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.method, "GET");
    assert.equal(requests[0]?.rawUrl, `${expectedPath}?state=open&limit=50&page=1`);
    assert.equal(requests[0]?.authorization, `token ${gtTok}`);
    assert.equal(requests[1]?.method, "POST");
    assert.equal(requests[1]?.rawUrl, expectedPath);
    assert.equal(requests[1]?.body?.head, `thermite/${h.campaignId}/${h.runId}`);
    assert.equal(requests[1]?.body?.base, "main");
    assert.match(String(requests[1]?.body?.body ?? ""), /\| Metric delta \| `-0\.22` \|/);

    // 3. Second champion finds open PR #9 matching head & base and updates it via PATCH (fork PR #77 untouched).
    const sha2 = await addCommitToMirror(
      fix.workDir,
      fix.mirrorBare,
      "kernel.c",
      "int v = 41;\n",
      "gitea pass 2",
    );
    await h.promote("att-gt-2", sha2, "gitea pass 2", -0.44);
    assert.equal(requests.length, 4);
    assert.equal(requests[2]?.method, "GET");
    assert.equal(requests[3]?.method, "PATCH");
    assert.equal(requests[3]?.rawUrl, `${expectedPath}/9`);
    assert.match(String(requests[3]?.body?.title ?? ""), /gitea pass 2/);
    assert.match(String(requests[3]?.body?.body ?? ""), /\| Metric delta \| `-0\.44` \|/);
    assert.equal(openPrs.length, 3);
    assert.equal(openPrs.find((p) => p.number === 77)?.title, "Fork PR with colliding branch");
    assert.equal(h.record.getState().runs[h.runId]?.lastGitSync?.prUrl, expectedPrUrl);

    // 4. Direct syncGiteaPullRequest returns { prUrl, number, created: false } for existing PR.
    const directRes = await syncGiteaPullRequest({
      remoteUrl: "https://codeberg.org/acme/matmul.git",
      head: `thermite/${h.campaignId}/${h.runId}`,
      base: "main",
      title: "Direct Gitea update",
      body: "Updated Gitea body",
      token: gtTok,
      apiBase: `${mock.baseUrl}/api/v1`,
    });
    assert.deepEqual(directRes, { prUrl: expectedPrUrl, number: 9, created: false });
  } finally {
    await mock.close();
    await h.sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("GitLab & Gitea security: reject HTTP 302 redirects without leaking tokens, validate apiBase/forge, and scrub error tokens", async () => {
  const glTok = "test-gitlab-token-123";
  const gtTok = "test-gitea-token-123";
  const pushGlTok = "test-gitlab-push-tok-456";
  let leakHits = 0;

  const mock = await startMockHttpServer((req, _bodyText, res) => {
    const rawUrl = req.url ?? "";
    if (rawUrl.startsWith("/leak-target")) {
      leakHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[]");
      return;
    }
    if (rawUrl.startsWith("/redirect/")) {
      res.writeHead(302, { location: `${mock.baseUrl}/leak-target` });
      res.end();
      return;
    }
    if (rawUrl.startsWith("/err-gitlab/")) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: `bad auth PRIVATE-TOKEN: ${glTok} raw=${glTok}` }));
      return;
    }
    if (rawUrl.startsWith("/err-gitea/")) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: `bad auth AUTHORIZATION: token ${gtTok} raw=${gtTok}` }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitsync-sec-"));
  const fix = await setupGitFixture(dir);
  try {
    // 1. HTTP 302 redirect is rejected cleanly and NEVER followed to /leak-target.
    await assert.rejects(
      () =>
        syncGitLabMergeRequest({
          remoteUrl: "https://gitlab.example.com/team/sub/repo.git",
          head: "feat-1",
          base: "main",
          title: "Redirect test",
          body: "Body",
          token: glTok,
          apiBase: `${mock.baseUrl}/redirect/api/v4`,
        }),
      (err) => isThermiteError(err) && /redirect \(302\)/i.test(err.message),
    );
    await assert.rejects(
      () =>
        syncGiteaPullRequest({
          remoteUrl: "https://gitea.example.com/acme/repo.git",
          head: "feat-1",
          base: "main",
          title: "Redirect test",
          body: "Body",
          token: gtTok,
          apiBase: `${mock.baseUrl}/redirect/api/v1`,
        }),
      (err) => isThermiteError(err) && /redirect \(302\)/i.test(err.message),
    );
    assert.equal(leakHits, 0, "tokens must never be forwarded across redirects");

    // 2. Tokens echoed in API errors are completely scrubbed.
    await assert.rejects(
      () =>
        syncGitLabMergeRequest({
          remoteUrl: "https://gitlab.example.com/team/sub/repo.git",
          head: "feat-1",
          base: "main",
          title: "Error scrub",
          body: "Body",
          token: glTok,
          apiBase: `${mock.baseUrl}/err-gitlab/api/v4`,
        }),
      (err) =>
        isThermiteError(err) && !err.message.includes(glTok) && err.message.includes("[redacted]"),
    );
    await assert.rejects(
      () =>
        syncGiteaPullRequest({
          remoteUrl: "https://gitea.example.com/acme/repo.git",
          head: "feat-1",
          base: "main",
          title: "Error scrub",
          body: "Body",
          token: gtTok,
          apiBase: `${mock.baseUrl}/err-gitea/api/v1`,
        }),
      (err) =>
        isThermiteError(err) && !err.message.includes(gtTok) && err.message.includes("[redacted]"),
    );

    // 3. Invalid non-http(s) or credential-bearing apiBase URLs fail validation.
    for (const badBase of [
      "ftp://gitlab.example.com/api/v4",
      "file:///etc/passwd",
      "https://user:pass@gitlab.example.com/api/v4",
    ]) {
      await assert.rejects(
        () =>
          syncGitLabMergeRequest({
            remoteUrl: "https://gitlab.example.com/team/repo.git",
            head: "feat-1",
            base: "main",
            title: "Bad base",
            body: "Body",
            token: glTok,
            apiBase: badBase,
          }),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
      await assert.rejects(
        () =>
          syncGiteaPullRequest({
            remoteUrl: "https://gitea.example.com/acme/repo.git",
            head: "feat-1",
            base: "main",
            title: "Bad base",
            body: "Body",
            token: gtTok,
            apiBase: badBase,
          }),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
    }

    // 4. Unrecognized forge and invalid explicit forge setting fail cleanly in plugin harness.
    const sha = await addCommitToMirror(
      fix.workDir,
      fix.mirrorBare,
      "kernel.c",
      "int v = 50;\n",
      "sec pass",
    );
    const hUnknown = await createHarness({
      mirrorBare: fix.mirrorBare,
      gitPolicy: { onChampion: "pr", base: "main" },
      remoteUrl: "https://unknown.example/acme/matmul.git",
    });
    try {
      await hUnknown.promote("att-unk", sha, "sec pass", -0.1);
      const sync = hUnknown.record.getState().runs[hUnknown.runId]?.lastGitSync;
      assert.equal(sync?.ok, false);
      assert.match(sync?.error ?? "", /forge/i);
    } finally {
      await hUnknown.sql.end();
    }

    const hBadForge = await createHarness({
      mirrorBare: fix.mirrorBare,
      gitPolicy: { onChampion: "pr", base: "main" },
      remoteUrl: "https://gitlab.example.com/team/matmul.git",
      settings: { forge: "unsupported" },
    });
    try {
      await hBadForge.promote("att-bad-f", sha, "sec pass", -0.1);
      const sync = hBadForge.record.getState().runs[hBadForge.runId]?.lastGitSync;
      assert.equal(sync?.ok, false);
      assert.match(sync?.error ?? "", /Unsupported git forge/);
    } finally {
      await hBadForge.sql.end();
    }

    // 5. Plugin-level secret scrubbing: API error & HTTPS push failure never expose tokens.
    const hErr = await createHarness({
      mirrorBare: fix.mirrorBare,
      gitPolicy: { onChampion: "pr", base: "main" },
      remoteUrl: "https://git.corp.example/acme/matmul.git",
      settings: {
        forge: "gitea",
        allowedHosts: "git.corp.example",
        giteaApiBase: `${mock.baseUrl}/err-gitea/api/v1`,
      },
      secrets: { gitea_token: gtTok },
    });
    try {
      await hErr.promote("att-err-gt", sha, "sec pass", -0.1);
      const sync = hErr.record.getState().runs[hErr.runId]?.lastGitSync;
      assert.equal(sync?.ok, false);
      assert.ok(sync?.error && !sync.error.includes(gtTok) && sync.error.includes("[redacted]"));
    } finally {
      await hErr.sql.end();
    }

    const pushB64 = Buffer.from(`oauth2:${pushGlTok}`, "utf8").toString("base64");
    const hPush = await createHarness({
      mirrorBare: fix.mirrorBare,
      gitPolicy: { onChampion: "push" },
      remoteUrl: "https://127.0.0.1:1/team/sub/matmul.git",
      settings: { forge: "gitlab", allowedHosts: "127.0.0.1" },
      secrets: { gitlab_token: pushGlTok },
    });
    try {
      await hPush.promote("att-gl-push", sha, "sec pass", -0.1);
      const sync = hPush.record.getState().runs[hPush.runId]?.lastGitSync;
      assert.equal(sync?.ok, false);
      assert.ok(sync?.error && !sync.error.includes(pushGlTok) && !sync.error.includes(pushB64));
    } finally {
      await hPush.sql.end();
    }
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Goal 10 audit regressions: C1 host allowlist/SSRF, H4 scrub-before-slice, M1 URL parsing, M2 Gitea pagination/fork, L1/L2/L4", async () => {
  const glTok = "test-gitlab-boundary-secret-987654";
  const gtTok = "test-gitea-boundary-secret-123456";

  // L1: plugin.json declares multi-forge description, settings, and secret entries.
  const manifest = parsePluginManifest(GIT_SYNC_MANIFEST);
  assert.match(manifest.description, /GitLab/);
  assert.match(manifest.description, /Gitea/);
  const settingMap = new Map(
    (manifest.extensions["com.usethermite"].settings ?? []).map((s) => [s.name, s]),
  );
  for (const key of ["forge", "allowedHosts", "gitlabApiBase", "giteaApiBase"]) {
    assert.ok(settingMap.has(key), `missing setting ${key}`);
  }
  for (const sec of ["git_token", "github_token", "gitlab_token", "gitea_token"]) {
    assert.equal(settingMap.get(sec)?.secret, true, `setting ${sec} must be marked secret`);
  }

  // M1: reject backslash confusion, HTTPS userinfo creds, SSH passwords, and cleartext http remoteUrls.
  for (const bad of [
    "https://gitlab.com\\evil.example/team/repo.git",
    "https://user:secret@gitlab.com/team/repo.git",
    "https://token-only@gitlab.com/team/repo.git",
    "ssh://git:secret@gitlab.example.com:2222/team/repo.git",
    "http://127.0.0.1:8080/team/repo.git",
  ]) {
    assert.equal(parseGitLabRepoPath(bad), null, `GitLab parser must reject ${bad}`);
    assert.equal(parseGiteaRepoSlug(bad), null, `Gitea parser must reject ${bad}`);
  }
  assert.deepEqual(parseAllowedHosts(" GitLab.Example.com, codeberg.org , gitlab.example.com "), [
    "gitlab.example.com",
    "codeberg.org",
  ]);
  assert.deepEqual(parseAllowedHosts(["Git.Corp.Example", "codeberg.org"]), [
    "git.corp.example",
    "codeberg.org",
  ]);

  // C1 & L4: host allowlist & case-insensitive HTTPS check in buildAllowedHttpsAuthEnv.
  assert.deepEqual(
    buildAllowedHttpsAuthEnv({
      pushUrl: "https://gitlab.attacker.example/team/repo.git",
      settings: {},
      forgeToken: glTok,
    }),
    {},
  );
  assert.deepEqual(
    buildAllowedHttpsAuthEnv({
      pushUrl: "https://gitlab.attacker.example/team/repo.git",
      settings: {},
      gitToken: glTok,
    }),
    {},
  );
  assert.deepEqual(
    buildAllowedHttpsAuthEnv({
      pushUrl: "https://127.0.0.1:9999/team/repo.git",
      settings: { forge: "gitlab" },
      forgeToken: glTok,
    }),
    {},
  );
  assert.deepEqual(
    buildAllowedHttpsAuthEnv({
      pushUrl: "https://gitlab.com/attacker/repo.git",
      settings: { gitlabApiBase: "https://gitlab.corp.example/api/v4" },
      forgeToken: glTok,
    }),
    {},
  );
  const upperEnv = buildAllowedHttpsAuthEnv({
    pushUrl: "HTTPS://gitlab.com/team/repo.git",
    settings: {},
    forgeToken: glTok,
  });
  const expectedGlB64 = Buffer.from(`oauth2:${glTok}`, "utf8").toString("base64");
  assert.equal(upperEnv.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${expectedGlB64}`);
  const corpEnv = buildAllowedHttpsAuthEnv({
    pushUrl: "https://gitlab.corp.example/team/repo.git",
    settings: { gitlabApiBase: "https://gitlab.corp.example/api/v4" },
    forgeToken: glTok,
  });
  assert.equal(corpEnv.GIT_CONFIG_KEY_0, "http.https://gitlab.corp.example.extraHeader");

  // L4: reject remote cleartext http:// in apiBase (loopback http:// remains allowed).
  for (const cleartext of [
    "http://gitlab.example.com/api/v4",
    "http://codeberg.org/api/v1",
    "http://192.0.2.10/api/v4",
  ]) {
    await assert.rejects(
      () =>
        syncGitLabMergeRequest({
          remoteUrl: "https://gitlab.com/team/repo.git",
          head: "feat-1",
          base: "main",
          title: "Cleartext apiBase",
          body: "Body",
          token: glTok,
          apiBase: cleartext,
        }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () =>
        syncGiteaPullRequest({
          remoteUrl: "https://codeberg.org/acme/repo.git",
          head: "feat-1",
          base: "main",
          title: "Cleartext apiBase",
          body: "Body",
          token: gtTok,
          apiBase: cleartext,
        }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
  }

  // Real local HTTP mock server for H4 (scrub-before-slice), M2 (pagination + fork PR), L2 (malformed MR).
  let mockHits = 0;
  const giteaPagesRequested: number[] = [];
  let giteaPatchedNum: number | null = null;
  let gitlabPosted = false;

  const mock = await startMockHttpServer((req, bodyText, res) => {
    mockHits += 1;
    const rawUrl = req.url ?? "";
    const method = (req.method ?? "GET").toUpperCase();
    const [pathPart = "", queryPart = ""] = rawUrl.split("?");
    const params = new URLSearchParams(queryPart);

    // H4: token straddling byte 200 in raw non-JSON error body.
    if (pathPart.startsWith("/slice-gl/")) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`${"a".repeat(190)}${glTok}-trailing`);
      return;
    }
    if (pathPart.startsWith("/slice-gt/")) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`${"b".repeat(190)}${gtTok}-trailing`);
      return;
    }

    // L2: GitLab GET returns malformed MR missing source_branch/target_branch -> must NOT match!
    if (pathPart === "/malformed-gl/api/v4/projects/team%2Frepo/merge_requests") {
      if (method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            { iid: 99, web_url: "https://gitlab.com/team/repo/-/merge_requests/99" },
          ]),
        );
        return;
      }
      if (method === "POST") {
        gitlabPosted = true;
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            iid: 100,
            web_url: "https://gitlab.com/team/repo/-/merge_requests/100",
          }),
        );
        return;
      }
    }

    // M2: Gitea page 1 has 50 non-matching PRs (incl. fork PR & null-repo PR), page 2 has matching PR #88.
    if (pathPart === "/paged-gt/api/v1/repos/acme/matmul/pulls" && method === "GET") {
      const page = Number(params.get("page") ?? "1");
      giteaPagesRequested.push(page);
      if (page === 1) {
        const page1 = Array.from({ length: 50 }, (_, i) => ({
          number: i + 1,
          html_url: `https://codeberg.org/acme/matmul/pulls/${i + 1}`,
          head:
            i === 0
              ? { ref: "feat-paged", repo: { full_name: "forker/matmul" } }
              : i === 1
                ? { ref: "feat-paged", repo: null }
                : { ref: `other-${i}`, repo: { full_name: "acme/matmul" } },
          base: { ref: "main", repo: { full_name: "acme/matmul" } },
        }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(page1));
        return;
      }
      if (page === 2) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              number: 88,
              html_url: "https://codeberg.org/acme/matmul/pulls/88",
              head: { ref: "feat-paged", repo: { full_name: "acme/matmul" } },
              base: { ref: "main", repo: { full_name: "acme/matmul" } },
            },
          ]),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[]");
      return;
    }
    if (pathPart === "/paged-gt/api/v1/repos/acme/matmul/pulls/88" && method === "PATCH") {
      giteaPatchedNum = 88;
      assert.ok(bodyText.includes("Paged title"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          number: 88,
          html_url: "https://codeberg.org/acme/matmul/pulls/88",
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitsync-audit-"));
  const fix = await setupGitFixture(dir);
  try {
    // H4 verification: token straddling byte 200 must leak ZERO prefix characters.
    await assert.rejects(
      () =>
        syncGitLabMergeRequest({
          remoteUrl: "https://gitlab.com/team/repo.git",
          head: "feat-1",
          base: "main",
          title: "Slice boundary",
          body: "Body",
          token: glTok,
          apiBase: `${mock.baseUrl}/slice-gl/api/v4`,
        }),
      (err) =>
        isThermiteError(err) &&
        !err.message.includes(glTok.slice(0, 8)) &&
        err.message.includes("[redacted]"),
    );
    await assert.rejects(
      () =>
        syncGiteaPullRequest({
          remoteUrl: "https://codeberg.org/acme/repo.git",
          head: "feat-1",
          base: "main",
          title: "Slice boundary",
          body: "Body",
          token: gtTok,
          apiBase: `${mock.baseUrl}/slice-gt/api/v1`,
        }),
      (err) =>
        isThermiteError(err) &&
        !err.message.includes(gtTok.slice(0, 8)) &&
        err.message.includes("[redacted]"),
    );

    // L2 verification: malformed MR without string branches is ignored and new MR #100 is created.
    const mrRes = await syncGitLabMergeRequest({
      remoteUrl: "https://gitlab.com/team/repo.git",
      head: "feat-1",
      base: "main",
      title: "Fresh MR",
      body: "Body",
      token: glTok,
      apiBase: `${mock.baseUrl}/malformed-gl/api/v4`,
    });
    assert.deepEqual(mrRes, {
      prUrl: "https://gitlab.com/team/repo/-/merge_requests/100",
      number: 100,
      created: true,
    });
    assert.equal(gitlabPosted, true);

    // M2 verification: Gitea paginates past 50 PRs (ignoring fork & null-repo PRs) and updates #88 on page 2.
    const pagedRes = await syncGiteaPullRequest({
      remoteUrl: "https://codeberg.org/acme/matmul.git",
      head: "feat-paged",
      base: "main",
      title: "Paged title",
      body: "Paged body",
      token: gtTok,
      apiBase: `${mock.baseUrl}/paged-gt/api/v1`,
    });
    assert.deepEqual(pagedRes, {
      prUrl: "https://codeberg.org/acme/matmul/pulls/88",
      number: 88,
      created: false,
    });
    assert.deepEqual(giteaPagesRequested, [1, 2]);
    assert.equal(giteaPatchedNum, 88);

    // C1 end-to-end plugin SSRF repros: attacker substring hosts & unallowlisted localhost NEVER receive fetch calls!
    const sha = await addCommitToMirror(
      fix.workDir,
      fix.mirrorBare,
      "kernel.c",
      "int v = 99;\n",
      "ssrf probe",
    );
    let fetchCalls = 0;
    const spyFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response("[]", { status: 200 });
    };
    const hitsBeforeSsrf = mockHits;
    const ssrfCases: Array<{
      remoteUrl: string;
      settings?: Record<string, string>;
      secrets: Record<string, string>;
    }> = [
      {
        remoteUrl: "https://gitlab.attacker.example/team/repo.git",
        secrets: { gitlab_token: glTok },
      },
      {
        remoteUrl: "https://gitea.attacker.example/acme/repo.git",
        secrets: { gitea_token: gtTok },
      },
      {
        remoteUrl: "https://forgejo.attacker.example/acme/repo.git",
        secrets: { gitea_token: gtTok },
      },
      {
        remoteUrl: "https://gitlab.attacker.example/team/repo.git",
        settings: { forge: "gitlab" },
        secrets: { gitlab_token: glTok },
      },
      {
        remoteUrl: `${mock.baseUrl}/team/repo.git`,
        settings: { forge: "gitlab" },
        secrets: { gitlab_token: glTok },
      },
      {
        remoteUrl: "https://gitlab.com/attacker/repo.git",
        settings: { gitlabApiBase: "https://gitlab.corp.example/api/v4" },
        secrets: { gitlab_token: glTok },
      },
    ];
    for (const [idx, c] of ssrfCases.entries()) {
      const hh = await createHarness({
        mirrorBare: fix.mirrorBare,
        gitPolicy: { onChampion: "pr", base: "main" },
        remoteUrl: c.remoteUrl,
        settings: c.settings,
        secrets: c.secrets,
        fetch: spyFetch,
      });
      try {
        await hh.promote(`att-ssrf-${idx}`, sha, "ssrf probe", -0.1);
        const sync = hh.record.getState().runs[hh.runId]?.lastGitSync;
        assert.equal(sync?.ok, false, `expected SSRF rejection for ${c.remoteUrl}`);
      } finally {
        await hh.sql.end();
      }
    }
    assert.equal(fetchCalls, 0, "SSRF probes must never trigger forge API calls");
    assert.equal(mockHits, hitsBeforeSsrf, "localhost SSRF probe must never hit local server");
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("MED-09: git-sync --force-with-lease ONLY on Thermite-owned branch after attempts.invalidate, never on custom branches, and atomic tag push", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitsync-med09-"));
  const addSiblingCommit = async (
    workDir: string,
    mirrorBare: string,
    baseSha: string,
    ref: string,
    content: string,
    msg: string,
  ): Promise<string> => {
    await runGit(["reset", "--hard", baseSha], workDir);
    await fs.writeFile(path.join(workDir, "kernel.c"), content, "utf8");
    await runGit(["add", "kernel.c"], workDir);
    await runGit(["commit", "-m", msg], workDir);
    const sha = await runGit(["rev-parse", "HEAD"], workDir);
    await runGit(["push", mirrorBare, `${sha}:refs/heads/${ref}`], workDir);
    return sha;
  };
  try {
    const fix = await setupGitFixture(dir);
    const shaA = await addSiblingCommit(
      fix.workDir,
      fix.mirrorBare,
      fix.baseSha,
      "sib-a",
      "int a = 1;\n",
      "champ A",
    );
    const shaB = await addSiblingCommit(
      fix.workDir,
      fix.mirrorBare,
      fix.baseSha,
      "sib-b",
      "int b = 2;\n",
      "champ B",
    );

    // 1. Thermite-owned default branch WITHOUT attempts.invalidate refuses non-FF force-push
    const hNoInv = await createHarness({
      mirrorBare: fix.mirrorBare,
      gitPolicy: { onChampion: "push" },
    });
    try {
      await hNoInv.promote("att-a", shaA, "champ A", -0.1);
      assert.equal(hNoInv.record.getState().runs[hNoInv.runId]?.lastGitSync?.ok, true);
      await hNoInv.promote("att-b-noinv", shaB, "champ B", -0.2);
      const syncFail = hNoInv.record.getState().runs[hNoInv.runId]?.lastGitSync;
      assert.equal(syncFail?.ok, false, "non-FF push without prior invalidation must fail closed");
    } finally {
      await hNoInv.sql.end();
    }

    // 2. Thermite-owned branch WITH attempts.invalidate recovers cleanly via --force-with-lease (including atomic tag push!)
    await fs.mkdir(path.join(dir, "case2"), { recursive: true });
    const fix2 = await setupGitFixture(path.join(dir, "case2"));
    const shaA2 = await addSiblingCommit(
      fix2.workDir,
      fix2.mirrorBare,
      fix2.baseSha,
      "sib-a2",
      "int a = 1;\n",
      "champ A2",
    );
    const shaB2 = await addSiblingCommit(
      fix2.workDir,
      fix2.mirrorBare,
      fix2.baseSha,
      "sib-b2",
      "int b = 2;\n",
      "champ B2",
    );
    const hInv = await createHarness({
      mirrorBare: fix2.mirrorBare,
      gitPolicy: { onChampion: "tag" },
    });
    try {
      await hInv.promote("att-a2", shaA2, "champ A2", -0.1);
      assert.equal(hInv.record.getState().runs[hInv.runId]?.lastGitSync?.ok, true);
      await hInv.record.dispatch({
        type: "attempt.invalidated",
        runId: hInv.runId,
        attemptId: "att-a2",
        reason: "flaky measurement",
        actor: ACTOR,
      });
      assert.equal(hInv.record.getState().runs[hInv.runId]?.hasInvalidatedAttempt, true);
      await hInv.promote("att-b2", shaB2, "champ B2", -0.2);
      const syncOk = hInv.record.getState().runs[hInv.runId]?.lastGitSync;
      assert.equal(syncOk?.ok, true, `expected force-with-lease recovery, got: ${syncOk?.error}`);
      const remoteHead = (
        await runGit([
          "--git-dir",
          fix2.originBare,
          "rev-parse",
          `refs/heads/thermite/${hInv.campaignId}/${hInv.runId}`,
        ])
      ).trim();
      assert.equal(remoteHead, shaB2);
      const remoteTag = (
        await runGit([
          "--git-dir",
          fix2.originBare,
          "rev-parse",
          `refs/tags/thermite/${hInv.campaignId}/champ-2^{commit}`,
        ])
      ).trim();
      assert.equal(remoteTag, shaB2);
    } finally {
      await hInv.sql.end();
    }

    // 3. Custom user branch (e.g. "thermite/champion") NEVER force-pushes even after attempts.invalidate,
    //    and in mode="tag" leaves ZERO dangling local or remote tags on non-FF failure!
    await fs.mkdir(path.join(dir, "case3"), { recursive: true });
    const fix3 = await setupGitFixture(path.join(dir, "case3"));
    const shaA3 = await addSiblingCommit(
      fix3.workDir,
      fix3.mirrorBare,
      fix3.baseSha,
      "sib-a3",
      "int a = 1;\n",
      "champ A3",
    );
    const shaB3 = await addSiblingCommit(
      fix3.workDir,
      fix3.mirrorBare,
      fix3.baseSha,
      "sib-b3",
      "int b = 2;\n",
      "champ B3",
    );
    const hCustom = await createHarness({
      mirrorBare: fix3.mirrorBare,
      gitPolicy: { onChampion: "tag", branch: "thermite/champion" },
    });
    try {
      await hCustom.promote("att-a3", shaA3, "champ A3", -0.1);
      assert.equal(hCustom.record.getState().runs[hCustom.runId]?.lastGitSync?.ok, true);
      await hCustom.record.dispatch({
        type: "attempt.invalidated",
        runId: hCustom.runId,
        attemptId: "att-a3",
        reason: "bad bench",
        actor: ACTOR,
      });
      await hCustom.promote("att-b3", shaB3, "champ B3", -0.2);
      const syncRefused = hCustom.record.getState().runs[hCustom.runId]?.lastGitSync;
      assert.equal(syncRefused?.ok, false, "custom user branch must NEVER be force-pushed");
      assert.match(syncRefused?.error ?? "", /non-fast-forward|non_fast_forward|rejected|custom/i);
      const localTags = (await runGit(["--git-dir", fix3.mirrorBare, "tag", "-l"]))
        .trim()
        .split("\n")
        .filter(Boolean);
      assert.equal(
        localTags.length,
        1,
        `failed atomic tag push must leave zero dangling local tags (got: ${localTags.join(", ")})`,
      );
      const remoteTags = (await runGit(["--git-dir", fix3.originBare, "tag", "-l"]))
        .trim()
        .split("\n")
        .filter(Boolean);
      assert.equal(remoteTags.length, 1, "failed atomic tag push must leave zero remote tag drift");
    } finally {
      await hCustom.sql.end();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Should-fix #11: bootControlRuntime seeds default-enabled git-sync DB row and registers GIT_SYNC_MANIFEST in bundledPluginManifests", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitsync-sf11-"));
  const sql = await createTestPgSql();
  const bus1 = createTestBus();
  const bus2 = createTestBus();
  const ownerGrant = createGrantFromProfile({
    id: "g-sf11",
    label: "owner",
    profile: "owner",
    grantedBy: "owner-1",
  });
  const ownerAuth = (viaWebPairing = false) => ({
    principalId: "owner-1",
    grant: ownerGrant,
    nowMs: Date.now(),
    ...(viaWebPairing ? { viaWebPairing: true } : {}),
  });
  let rt1: Awaited<ReturnType<typeof bootControlRuntime>> | null = null;
  let rt2: Awaited<ReturnType<typeof bootControlRuntime>> | null = null;
  try {
    rt1 = await bootControlRuntime({
      dataDir: path.join(dir, "data"),
      sql,
      bus: bus1,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      onLog: () => {},
    });

    // 1. Fresh DB already has a seeded enabled=TRUE row for git-sync without needing plugins.install first
    const [seededRow] = await sql<{ name: string; enabled: boolean; source: string }>`
      SELECT name, enabled, source FROM thermite_plugins WHERE name = 'git-sync'
    `;
    assert.deepEqual(seededRow, {
      name: "git-sync",
      enabled: true,
      source: "bundled:git-sync",
    });

    // 2. plugins.set_enabled({ name: "git-sync", enabled: false }) succeeds directly on fresh DB
    await rt1.server.door.execute(
      "plugins.set_enabled",
      { name: "git-sync", enabled: false },
      ownerAuth(),
    );
    assert.equal(rt1.pluginHost.getPlugin("git-sync"), null);

    // 3. Even while git-sync is disabled, plugins.install over web-pairing enforces assertNotWebPairingForSecrets
    const door1 = rt1.server.door;
    await assert.rejects(
      () =>
        door1.execute(
          "plugins.install",
          { source: "git-sync", settings: { allowLocalPush: "true" } },
          ownerAuth(true),
        ),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // 4. Restarting Control preserves enabled=FALSE (ON CONFLICT DO NOTHING does not overwrite)
    await rt1.close();
    rt1 = null;
    rt2 = await bootControlRuntime({
      dataDir: path.join(dir, "data"),
      sql,
      bus: bus2,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      onLog: () => {},
    });
    assert.equal(rt2.pluginHost.getPlugin("git-sync"), null);
    const [afterRestart] = await sql<{ enabled: boolean }>`
      SELECT enabled FROM thermite_plugins WHERE name = 'git-sync'
    `;
    assert.equal(afterRestart?.enabled, false);
  } finally {
    await rt1?.close();
    await rt2?.close();
    await bus1.close();
    await bus2.close();
    await sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
