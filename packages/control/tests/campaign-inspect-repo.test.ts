import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { CORE_ACTIONS, compileMcpTools, getCoreAction } from "@thermite/core/api";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { createGrantFromProfile } from "@thermite/core/policy";
import { createControlServer } from "../src/index.ts";
import {
  INSPECT_REPO_MAX_TOTAL_SNIPPET_BYTES,
  inspectRepositoryTreeAndFiles,
  validateInspectRepoPath,
} from "../src/walls/worktree.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileP = promisify(execFile);

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Thermite Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Thermite Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

async function runGit(args: string[], cwd: string): Promise<string> {
  const res = await execFileP("git", args, { cwd, env: GIT_ENV });
  return res.stdout.trim();
}

async function createRichFixtureRepo(baseDir: string): Promise<{
  workDir: string;
  markerPath: string;
  mainSha: string;
  featureSha: string;
}> {
  const workDir = join(baseDir, "source-repo");
  const markerPath = join(baseDir, "hook-or-smudge-ran.marker");
  await mkdir(join(workDir, "src"), { recursive: true });
  await mkdir(join(workDir, "docs"), { recursive: true });

  await runGit(["init", "-b", "main"], workDir);
  await writeFile(join(workDir, "README.md"), "# Matmul Demo\nFast CPU kernel.\n", "utf8");
  await writeFile(join(workDir, "src", "kernel.c"), "int kernel(void) { return 42; }\n", "utf8");
  await writeFile(join(workDir, "docs", "guide.md"), "Guide contents.\n", "utf8");
  await writeFile(
    join(workDir, "weights.bin"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]),
  );
  // Multi-byte UTF-8 file (repeated 3-byte euro sign)
  await writeFile(join(workDir, "utf8.txt"), "€".repeat(300), "utf8");
  // Four large 12 KiB text files to test per-file truncation and 32 KiB total cap
  for (let i = 1; i <= 4; i += 1) {
    await writeFile(
      join(workDir, `large-${i}.txt`),
      `FILE_${i}_${String(i).repeat(12 * 1024 - 7)}`,
      "utf8",
    );
  }
  // Extra files so totalFiles > 12 for maxFiles truncation tests
  for (let i = 1; i <= 5; i += 1) {
    await writeFile(join(workDir, `extra-${i}.txt`), `extra ${i}\n`, "utf8");
  }
  // Symlinks: safe in-tree, escaping absolute, escaping relative, escaping dir, and cycle
  await symlink("docs/guide.md", join(workDir, "safe-link.md"));
  await symlink("/etc/passwd", join(workDir, "escape-abs"));
  await symlink("../../etc/passwd", join(workDir, "escape-rel"));
  await symlink("/etc", join(workDir, "escape-dir"));
  await symlink("loop-b", join(workDir, "loop-a"));
  await symlink("loop-a", join(workDir, "loop-b"));

  // Smudge filter attribute in repo + malicious local git config & hooks (must NEVER run!)
  await writeFile(join(workDir, ".gitattributes"), "*.md filter=evil\n", "utf8");
  await runGit(["config", "filter.evil.smudge", `sh -c 'touch "${markerPath}"; cat'`], workDir);
  await runGit(["add", "."], workDir);
  await runGit(["commit", "-m", "initial commit"], workDir);
  const mainSha = await runGit(["rev-parse", "HEAD"], workDir);
  await runGit(["tag", "v1.0.0"], workDir);

  // Add a feature branch to test explicit `ref`
  await runGit(["checkout", "-b", "feature/bench"], workDir);
  await writeFile(join(workDir, "bench.txt"), "feature branch benchmark\n", "utf8");
  await runGit(["add", "bench.txt"], workDir);
  await runGit(["commit", "-m", "add bench"], workDir);
  const featureSha = await runGit(["rev-parse", "HEAD"], workDir);
  await runGit(["checkout", "main"], workDir);

  // Install executable hooks in source repo's .git/hooks/ after commits so they would fire if triggered
  const hooksDir = join(workDir, ".git", "hooks");
  await mkdir(hooksDir, { recursive: true });
  for (const hook of [
    "post-checkout",
    "post-merge",
    "pre-receive",
    "post-receive",
    "fsmonitor-watchman",
  ]) {
    const hookPath = join(hooksDir, hook);
    await writeFile(hookPath, `#!/bin/sh\ntouch "${markerPath}"\n`, "utf8");
    await chmod(hookPath, 0o755);
  }

  return { workDir, markerPath, mainSha, featureSha };
}

test("inspectRepositoryTreeAndFiles: bare mirror read-only inspection, zero hooks/worktrees, symlinks, binary, truncation & 32 KiB cap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-inspect-unit-"));
  const mirrorsDir = join(dir, "mirrors");
  const worktreesDir = join(dir, "worktrees");

  try {
    const { workDir, markerPath, mainSha, featureSha } = await createRichFixtureRepo(dir);

    // 1. Basic inspection of tree + text, binary, symlinks, dir, and missing files
    const res = await inspectRepositoryTreeAndFiles({
      mirrorsDir,
      worktreesDir,
      repoUrl: workDir,
      paths: [
        "README.md",
        "src/kernel.c",
        "weights.bin",
        "safe-link.md",
        "escape-abs",
        "escape-rel",
        "escape-dir/passwd",
        "loop-a",
        "src",
        "does-not-exist.txt",
      ],
      maxFiles: 5,
    });

    assert.equal(res.ok, true);
    assert.equal(res.resolvedBranch, "main");
    assert.equal(res.commitSha, mainSha);
    assert.ok(res.totalFiles >= 15);
    assert.equal(res.treeTruncated, true);
    assert.equal(res.files.length, 5);
    assert.deepEqual(
      res.files,
      [...res.files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );

    const byPath = new Map(res.snippets.map((s) => [s.path, s]));
    assert.equal(byPath.get("README.md")?.content, "# Matmul Demo\nFast CPU kernel.\n");
    assert.equal(byPath.get("README.md")?.truncated, false);
    assert.equal(byPath.get("README.md")?.binary, false);

    assert.equal(byPath.get("src/kernel.c")?.content, "int kernel(void) { return 42; }\n");

    assert.equal(byPath.get("weights.bin")?.binary, true);
    assert.equal(byPath.get("weights.bin")?.content, undefined);
    assert.equal(byPath.get("weights.bin")?.sizeBytes, 12);

    // Safe in-tree symlink resolves cleanly inside bare git tree
    assert.equal(byPath.get("safe-link.md")?.content, "Guide contents.\n");

    // Escaping & cyclic symlinks are strictly rejected without dereferencing host filesystem
    for (const badLink of ["escape-abs", "escape-rel", "escape-dir/passwd", "loop-a"]) {
      const snip = byPath.get(badLink);
      assert.equal(snip?.content, undefined, `${badLink} must not return content`);
      assert.match(snip?.error ?? "", /symlink/i);
    }
    assert.ok(res.warnings.some((w) => /symlink/i.test(w)));

    // Directory and missing file produce structured per-snippet errors
    assert.equal(byPath.get("src")?.content, undefined);
    assert.match(byPath.get("src")?.error ?? "", /directory/i);
    assert.equal(byPath.get("does-not-exist.txt")?.content, undefined);
    assert.match(byPath.get("does-not-exist.txt")?.error ?? "", /not found/i);

    // Zero hooks or smudge filters executed, and zero worktrees checked out
    assert.equal(await stat(markerPath).catch(() => null), null);
    assert.equal(await stat(worktreesDir).catch(() => null), null);

    // 2. Explicit ref (branch, tag, commit SHA, and missing ref)
    const branchRes = await inspectRepositoryTreeAndFiles({
      mirrorsDir,
      worktreesDir,
      repoUrl: workDir,
      ref: "feature/bench",
      paths: ["bench.txt"],
    });
    assert.equal(branchRes.ok, true);
    assert.equal(branchRes.resolvedBranch, "feature/bench");
    assert.equal(branchRes.commitSha, featureSha);
    assert.equal(branchRes.snippets[0]?.content, "feature branch benchmark\n");

    const tagRes = await inspectRepositoryTreeAndFiles({
      mirrorsDir,
      worktreesDir,
      repoUrl: workDir,
      ref: "v1.0.0",
    });
    assert.equal(tagRes.ok, true);
    assert.equal(tagRes.commitSha, mainSha);

    const missingRefRes = await inspectRepositoryTreeAndFiles({
      mirrorsDir,
      worktreesDir,
      repoUrl: workDir,
      ref: "no-such-branch",
    });
    assert.equal(missingRefRes.ok, false);
    assert.match(missingRefRes.warnings[0] ?? "", /not found/i);

    // 3. Per-file UTF-8 boundary truncation + 32 KiB total snippet payload cap
    const utf8Res = await inspectRepositoryTreeAndFiles({
      mirrorsDir,
      worktreesDir,
      repoUrl: workDir,
      paths: ["utf8.txt"],
      maxBytesPerFile: 256,
    });
    assert.equal(utf8Res.ok, true);
    const utf8Snip = utf8Res.snippets[0];
    assert.ok(utf8Snip?.content);
    assert.equal(utf8Snip.truncated, true);
    assert.ok(Buffer.byteLength(utf8Snip.content, "utf8") <= 256);
    assert.equal(utf8Snip.content.includes("\uFFFD"), false);

    const capRes = await inspectRepositoryTreeAndFiles({
      mirrorsDir,
      worktreesDir,
      repoUrl: workDir,
      paths: ["large-1.txt", "large-2.txt", "large-3.txt", "large-4.txt"],
      maxBytesPerFile: 16_384,
    });
    assert.equal(capRes.ok, true);
    const totalSnippetBytes = capRes.snippets.reduce(
      (sum, s) => sum + (s.content ? Buffer.byteLength(s.content, "utf8") : 0),
      0,
    );
    assert.ok(
      totalSnippetBytes <= INSPECT_REPO_MAX_TOTAL_SNIPPET_BYTES,
      `total snippet bytes ${totalSnippetBytes} exceeded 32 KiB`,
    );
    assert.equal(totalSnippetBytes, INSPECT_REPO_MAX_TOTAL_SNIPPET_BYTES);
    assert.equal(capRes.snippets[0]?.truncated, false);
    assert.equal(capRes.snippets[1]?.truncated, false);
    assert.equal(capRes.snippets[2]?.truncated, true);
    assert.equal(capRes.snippets[3]?.content, undefined);
    assert.match(capRes.snippets[3]?.error ?? "", /32 KiB/i);
    assert.ok(capRes.warnings.some((w) => /32 KiB/i.test(w)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("inspectRepositoryTreeAndFiles: rejects traversal paths, embedded credentials, SSRF hosts, and remote URLs in offlineMode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-inspect-sec-"));
  const mirrorsDir = join(dir, "mirrors");

  try {
    const { workDir } = await createRichFixtureRepo(dir);

    for (const badPath of [
      "../etc/passwd",
      "src/../../etc/passwd",
      "/etc/passwd",
      "README.md\0.txt",
      "src\\kernel.c",
      ".git/config",
      "sub/.git/HEAD",
      ".",
      "src/",
    ]) {
      assert.equal(validateInspectRepoPath(badPath).ok, false, `expected invalid path: ${badPath}`);
      await assert.rejects(
        () =>
          inspectRepositoryTreeAndFiles({
            mirrorsDir,
            repoUrl: workDir,
            paths: [badPath],
          }),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
    }

    // Embedded credentials and unsafe schemes / SSRF metadata / loopback
    const imdsIp = [169, 254, 169, 254].join(".");
    for (const badUrl of [
      "https://user:secret-pat-val@github.com/org/repo.git",
      "ftp://example.com/repo.git",
      "ext::sh -c id",
      `https://${imdsIp}/latest/meta-data`,
      "https://metadata.google.internal/org/repo.git",
      "http://127.0.0.1:9999/org/repo.git",
    ]) {
      await assert.rejects(
        () =>
          inspectRepositoryTreeAndFiles({
            mirrorsDir,
            repoUrl: badUrl,
            allowLoopback: false,
          }),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
    }

    // Invalid git refs
    for (const badRef of ["--upload-pack=id", "main..evil", "main\0x"]) {
      await assert.rejects(
        () =>
          inspectRepositoryTreeAndFiles({
            mirrorsDir,
            repoUrl: workDir,
            ref: badRef,
          }),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
    }

    // offlineMode rejects remote HTTPS/SSH & non-LAN IPs while allowing local paths and LAN policy
    for (const remoteUrl of [
      "https://github.com/org/repo.git",
      "git@github.com:org/repo.git",
      "ssh://git.example.com/org/repo.git",
      "https://203.0.113.10/org/repo.git",
    ]) {
      await assert.rejects(
        () =>
          inspectRepositoryTreeAndFiles({
            mirrorsDir,
            repoUrl: remoteUrl,
            offlineMode: true,
          }),
        (err) =>
          isThermiteError(err) && err.code === "FORBIDDEN" && /OFFLINE_MODE/.test(err.message),
      );
    }

    // LAN hostname resolving to non-LAN IP is also blocked in offlineMode
    await assert.rejects(
      () =>
        inspectRepositoryTreeAndFiles({
          mirrorsDir,
          repoUrl: "https://gitea.local/org/repo.git",
          offlineMode: true,
          resolveHost: async () => ["203.0.113.20"],
        }),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN" && /OFFLINE_MODE/.test(err.message),
    );

    // Local repo succeeds in offlineMode
    const localOffline = await inspectRepositoryTreeAndFiles({
      mirrorsDir,
      repoUrl: workDir,
      offlineMode: true,
      paths: ["README.md"],
    });
    assert.equal(localOffline.ok, true);
    assert.equal(localOffline.snippets[0]?.content, "# Matmul Demo\nFast CPU kernel.\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("campaigns.inspect_repo Door parity (REST, MCP, ThermiteClient), worker/advisor 403, audit, offlineMode & gitCredentialId", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-inspect-door-"));
  const reposDir = join(dir, "repos");
  const sql = await createTestPgSql();
  const receivedAuthHeaders: string[] = [];

  // Lightweight loopback HTTP server that checks Basic auth and returns 401/404 cleanly without leaking secrets
  const authProbeServer = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth) receivedAuthHeaders.push(auth);
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("repo not found");
  });
  await new Promise<void>((resolve) => authProbeServer.listen(0, "127.0.0.1", () => resolve()));
  const probeAddr = authProbeServer.address();
  assert.ok(probeAddr && typeof probeAddr === "object");
  const loopbackUrl = `http://127.0.0.1:${probeAddr.port}/org/private-repo.git`;

  const ctl = await createControlServer({
    sql,
    port: 0,
    reposDir,
    secretKeyPath: join(dir, "secret.key"),
    noAuthLoopback: false,
    allowLoopbackGit: true,
    resolveGitHost: async (host) => (host === "127.0.0.1" ? ["127.0.0.1"] : ["198.51.100.10"]),
  });

  try {
    const { workDir, mainSha } = await createRichFixtureRepo(dir);

    // Verify CORE_ACTIONS metadata
    const def = getCoreAction("campaigns.inspect_repo");
    assert.equal(def.http.method, "POST");
    assert.equal(def.http.path, "/v1/campaigns/inspect-repo");
    assert.equal(def.capability, "runs:read");
    assert.equal(def.idempotent, true);
    assert.equal(def.mcp?.readOnly, true);

    // Bootstrap owner + create viewer and delegate tokens
    const bootRes = await fetch(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "super-strong-password" }),
    });
    assert.equal(bootRes.status, 201);
    const ownerCookie = (bootRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { cookie: ownerCookie },
    });
    const viewerTok = await ownerClient.call("tokens.create", {
      label: "viewer-inspect",
      principalKind: "operator_token",
      profile: "viewer",
    });
    const delegateTok = await ownerClient.call("tokens.create", {
      label: "delegate-inspect",
      principalKind: "delegated_agent",
      profile: "autonomous_delegate",
    });
    const viewerClient = createThermiteClient({ baseUrl: ctl.url, token: viewerTok.token });

    // 1. ThermiteClient parity (viewer has runs:read)
    const viaClient = await viewerClient.call("campaigns.inspect_repo", {
      repoUrl: workDir,
      paths: ["README.md", "weights.bin"],
    });
    assert.equal(viaClient.ok, true);
    assert.equal(viaClient.resolvedBranch, "main");
    assert.equal(viaClient.commitSha, mainSha);
    assert.equal(viaClient.snippets[0]?.content, "# Matmul Demo\nFast CPU kernel.\n");
    assert.equal(viaClient.snippets[1]?.binary, true);

    // 2. REST parity
    const restRes = await fetch(`${ctl.url}/v1/campaigns/inspect-repo`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${delegateTok.token}`,
      },
      body: JSON.stringify({ repoUrl: workDir, paths: ["src/kernel.c"] }),
    });
    assert.equal(restRes.status, 200);
    const viaRest = (await restRes.json()) as typeof viaClient;
    assert.equal(viaRest.ok, true);
    assert.equal(viaRest.snippets[0]?.content, "int kernel(void) { return 42; }\n");

    // 3. MCP parity (tools/list + tools/call)
    const mcpListRes = await fetch(`${ctl.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${viewerTok.token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(mcpListRes.status, 200);
    const mcpListBody = (await mcpListRes.json()) as {
      result: {
        tools: Array<{
          name: string;
          annotations?: { readOnlyHint?: boolean; idempotentHint?: boolean };
        }>;
      };
    };
    const inspectTool = mcpListBody.result.tools.find((t) => t.name === "campaigns_inspect_repo");
    assert.ok(inspectTool, "campaigns_inspect_repo must be exposed in viewer MCP tools");
    assert.equal(inspectTool.annotations?.readOnlyHint, true);
    assert.equal(inspectTool.annotations?.idempotentHint, true);

    const mcpCallRes = await fetch(`${ctl.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${viewerTok.token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "campaigns_inspect_repo",
          arguments: { repoUrl: workDir, paths: ["README.md"] },
        },
      }),
    });
    assert.equal(mcpCallRes.status, 200);
    const mcpCallBody = (await mcpCallRes.json()) as {
      result: { isError?: boolean; content: Array<{ text?: string }> };
    };
    assert.notEqual(mcpCallBody.result.isError, true);
    const parsedMcp = JSON.parse(mcpCallBody.result.content[0]?.text ?? "{}") as typeof viaClient;
    assert.equal(parsedMcp.ok, true);
    assert.equal(parsedMcp.commitSha, mainSha);

    // 4. Internal run_worker & run_advisor principals structurally denied (403 FORBIDDEN + 0 MCP tools)
    const ownerGrant = createGrantFromProfile({
      id: "g-owner-test",
      label: "Owner",
      profile: "owner",
      grantedBy: "owner",
    });
    for (const internalKind of ["run_worker", "run_advisor"] as const) {
      assert.deepEqual(
        compileMcpTools(CORE_ACTIONS, ownerGrant, Date.now(), { callerKind: internalKind }),
        [],
      );
      await assert.rejects(
        () =>
          ctl.door.execute(
            "campaigns.inspect_repo",
            { repoUrl: workDir },
            {
              principalId: `${internalKind}-1`,
              grant: ownerGrant,
              callerKind: internalKind,
              nowMs: Date.now(),
            },
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
    }

    // 5. Traversal & embedded credentials rejected at Door boundary (400 VALIDATION_ERROR)
    for (const badBody of [
      { repoUrl: workDir, paths: ["../etc/passwd"] },
      { repoUrl: workDir, paths: ["/etc/passwd"] },
      { repoUrl: workDir, paths: ["README.md\0.txt"] },
      { repoUrl: "https://user:secret-val@github.com/org/repo.git" },
    ]) {
      const badRes = await fetch(`${ctl.url}/v1/campaigns/inspect-repo`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${viewerTok.token}`,
        },
        body: JSON.stringify(badBody),
      });
      assert.equal(badRes.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
    }

    // 6. Server-side gitCredentialId matching/pinning & zero secret leakage
    const patSecret = "synthetic-local-pat-secret-999";
    const createCredRes = await fetch(`${ctl.url}/v1/git/credentials`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({
        name: "Loopback PAT",
        kind: "https_pat",
        host: "127.0.0.1",
        username: "gituser",
        token: patSecret,
      }),
    });
    assert.equal(createCredRes.status, 201);
    const createdCred = ((await createCredRes.json()) as { credential: { id: string } }).credential;
    assert.ok(createdCred.id);

    // Credential on local repo is rejected
    await assert.rejects(
      () =>
        ownerClient.call("campaigns.inspect_repo", {
          repoUrl: workDir,
          gitCredentialId: createdCred.id,
        }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    // Unknown gitCredentialId is rejected with NOT_FOUND
    await assert.rejects(
      () =>
        ownerClient.call("campaigns.inspect_repo", {
          repoUrl: loopbackUrl,
          gitCredentialId: "gcred_nonexistent",
        }),
      (err) => isThermiteError(err) && err.code === "NOT_FOUND",
    );

    // Valid pinned credential is applied server-side as Basic Authorization header and never leaked
    const credInspect = await ownerClient.call("campaigns.inspect_repo", {
      repoUrl: loopbackUrl,
      gitCredentialId: createdCred.id,
    });
    assert.equal(credInspect.ok, false);
    const expectedAuth = `basic ${Buffer.from(`gituser:${patSecret}`, "utf8").toString("base64")}`;
    assert.ok(
      receivedAuthHeaders.some((h) => h.toLowerCase() === expectedAuth.toLowerCase()),
      "expected git clone to send server-side sealed PAT Authorization header",
    );
    const serialized = JSON.stringify(credInspect);
    assert.equal(serialized.includes(patSecret), false, "PAT secret must never leak in response");

    // 7. settings.offlineMode blocks remote URLs while allowing local repos
    await ownerClient.call("settings.update", {
      patch: { registries: { offlineMode: true } },
    });
    await assert.rejects(
      () =>
        viewerClient.call("campaigns.inspect_repo", {
          repoUrl: "https://github.com/org/repo.git",
        }),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN" && /OFFLINE_MODE/.test(err.message),
    );
    const localInOffline = await viewerClient.call("campaigns.inspect_repo", {
      repoUrl: workDir,
      paths: ["README.md"],
    });
    assert.equal(localInOffline.ok, true);

    // 8. thermite_audit emitted for campaigns.inspect_repo calls
    const auditRows = await sql<{ action: string; capability: string; ok: boolean }>`
      SELECT action, capability, ok
      FROM thermite_audit
      WHERE action = 'campaigns.inspect_repo'
    `;
    assert.ok(auditRows.length >= 4, `expected >= 4 audit rows, got ${auditRows.length}`);
    for (const row of auditRows) {
      assert.equal(row.capability, "runs:read");
      assert.equal(row.ok, true);
    }
  } finally {
    await ctl.close();
    await new Promise<void>((resolve) => authProbeServer.close(() => resolve()));
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});
