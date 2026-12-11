import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { bootControlRuntime } from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileP = promisify(execFile);

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Thermite Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Thermite Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_TERMINAL_PROMPT: "0",
};

async function git(args: readonly string[], cwd?: string): Promise<string> {
  const res = await execFileP("git", [...args], { cwd, env: GIT_ENV });
  return res.stdout.trim();
}

function pktLine(line: string): Buffer {
  const len = (line.length + 4).toString(16).padStart(4, "0");
  return Buffer.from(`${len}${line}`, "utf8");
}

async function startGitHttpServer(opts: {
  repos: Readonly<Record<string, { barePath: string; auth?: { user: string; token: string } }>>;
}): Promise<{
  baseUrl: string;
  port: number;
  authHeaders: string[];
  close: () => Promise<void>;
}> {
  const authHeaders: string[] = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const matchedKey = Object.keys(opts.repos).find((k) => u.pathname.startsWith(`/${k}/`));
    if (!matchedKey) {
      res.statusCode = 404;
      res.end("Not found\n");
      return;
    }
    const repo = opts.repos[matchedKey];
    if (!repo) {
      res.statusCode = 404;
      res.end("Not found\n");
      return;
    }
    if (repo.auth) {
      const rawAuth = String(req.headers.authorization ?? "");
      authHeaders.push(rawAuth);
      const expected =
        `basic ${Buffer.from(`${repo.auth.user}:${repo.auth.token}`, "utf8").toString("base64")}`.toLowerCase();
      if (rawAuth.trim().toLowerCase() !== expected) {
        res.statusCode = 401;
        res.setHeader("WWW-Authenticate", 'Basic realm="Thermite Plugin Test Git"');
        res.end("Unauthorized\n");
        return;
      }
    }

    const sub = u.pathname.slice(matchedKey.length + 1);
    if (req.method === "GET" && sub === "/info/refs") {
      const service = u.searchParams.get("service");
      if (service !== "git-upload-pack") {
        res.statusCode = 403;
        res.end("Unsupported service\n");
        return;
      }
      const child = spawn("git", [
        "upload-pack",
        "--stateless-rpc",
        "--advertise-refs",
        repo.barePath,
      ]);
      const chunks: Buffer[] = [];
      child.stdout.on("data", (d: Buffer) => chunks.push(d));
      child.on("close", (code) => {
        if (code !== 0) {
          res.statusCode = 500;
          res.end("git failed\n");
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", `application/x-${service}-advertisement`);
        res.setHeader("Cache-Control", "no-cache");
        res.end(Buffer.concat([pktLine(`# service=${service}\n`), Buffer.from("0000"), ...chunks]));
      });
      return;
    }
    if (req.method === "POST" && sub === "/git-upload-pack") {
      const bodyChunks: Buffer[] = [];
      req.on("data", (d: Buffer) => bodyChunks.push(d));
      req.on("end", () => {
        const child = spawn("git", ["upload-pack", "--stateless-rpc", repo.barePath]);
        const outChunks: Buffer[] = [];
        child.stdout.on("data", (d: Buffer) => outChunks.push(d));
        child.on("close", (code) => {
          if (code !== 0) {
            res.statusCode = 500;
            res.end("git rpc failed\n");
            return;
          }
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/x-git-upload-pack-result");
          res.end(Buffer.concat(outChunks));
        });
        child.stdin.end(Buffer.concat(bodyChunks));
      });
      return;
    }
    res.statusCode = 404;
    res.end("Not found\n");
  });

  await new Promise<void>((resolveReady) => server.listen(0, "127.0.0.1", () => resolveReady()));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    authHeaders,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

async function createPluginGitRepo(
  baseDir: string,
  repoName: string,
  files: Readonly<Record<string, string>>,
  opts?: { symlinkEntry?: { link: string; target: string }; tag?: string },
): Promise<{ barePath: string; workPath: string; headSha: string }> {
  const workPath = join(baseDir, `${repoName}-work`);
  const barePath = join(baseDir, `${repoName}.git`);
  await mkdir(workPath, { recursive: true });
  await git(["init", "--initial-branch=main"], workPath);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(workPath, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  if (opts?.symlinkEntry) {
    const linkFull = join(workPath, opts.symlinkEntry.link);
    await mkdir(join(linkFull, ".."), { recursive: true });
    await symlink(opts.symlinkEntry.target, linkFull);
  }
  await git(["add", "-A"], workPath);
  await git(["commit", "-m", "initial plugin commit"], workPath);
  if (opts?.tag) {
    await git(["tag", opts.tag], workPath);
  }
  const headSha = await git(["rev-parse", "HEAD"], workPath);
  await git(["clone", "--bare", workPath, barePath]);
  return { barePath, workPath, headSha };
}

function makePluginFiles(slug: string, version: string, tagLabel: string, broken = false) {
  return {
    "plugin.json": JSON.stringify(
      {
        name: slug,
        version,
        description: `Git test plugin ${slug} ${version}`,
        license: "Apache-2.0",
        extensions: {
          "com.usethermite": {
            minThermite: "1.0.0",
            category: "observability",
            control: "./src/index.ts",
            migrations: "./migrations",
          },
        },
      },
      null,
      2,
    ),
    "migrations/001_init.sql": `CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, label TEXT NOT NULL);`,
    "src/index.ts": broken
      ? `export function setup() { throw new Error("intentional broken plugin load"); }\n`
      : [
          `export async function setup(t) {`,
          `  await t.sql\`CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, label TEXT NOT NULL)\`;`,
          `  t.route("GET", "/ping", async () => {`,
          `    const rows = await t.sql\`SELECT COUNT(*)::int AS cnt FROM items\`;`,
          `    return { status: 200, body: { ok: true, version: ${JSON.stringify(version)}, label: ${JSON.stringify(tagLabel)}, items: Number(rows[0]?.cnt ?? 0) } };`,
          `  }, { auth: "public" });`,
          `}`,
          "",
        ].join("\n"),
  };
}

async function bootstrapOwner(baseUrl: string) {
  const res = await fetch(`${baseUrl}/v1/auth/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      username: "owner",
      password: "test-owner-password-123456",
      displayName: "Owner",
    }),
  });
  assert.equal(res.status, 201, `bootstrap failed: ${await res.text()}`);
  const setCookie = res.headers.get("set-cookie");
  assert.ok(setCookie, "missing session cookie");
  const cookie = setCookie.split(";")[0] ?? "";
  const client = createThermiteClient({
    baseUrl,
    fetch: (input, init) =>
      fetch(input, {
        ...init,
        headers: { ...(init?.headers as Record<string, string>), cookie },
      }),
  });
  return { cookie, client };
}

describe("plugins.install from Git URL", () => {
  test("clones public & private Git plugin repos, runs migrations, mounts routes, enforces owner session & rollback", async () => {
    const root = await mkdtemp(join(tmpdir(), "thermite-git-plug-"));
    const reposRoot = join(root, "repos");
    const dataDir = join(root, "data");
    const pluginsDir = join(root, "plugins");
    await mkdir(reposRoot, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(pluginsDir, { recursive: true });

    const pubRepo = await createPluginGitRepo(
      reposRoot,
      "git-echo",
      makePluginFiles("git-echo", "1.0.0", "v1-tag"),
      { tag: "v1.0.0" },
    );
    // Push a second commit (1.1.0) on main so v1.0.0 tag and main differ
    for (const [rel, content] of Object.entries(makePluginFiles("git-echo", "1.1.0", "v11-main"))) {
      await writeFile(join(pubRepo.workPath, rel), content, "utf8");
    }
    await git(["add", "-A"], pubRepo.workPath);
    await git(["commit", "-m", "bump to 1.1.0"], pubRepo.workPath);
    const v11Sha = await git(["rev-parse", "HEAD"], pubRepo.workPath);
    await git(["push", pubRepo.barePath, "main"], pubRepo.workPath);

    // Push a broken branch to verify atomic rollback on re-install failure
    await git(["checkout", "-b", "broken-upgrade"], pubRepo.workPath);
    for (const [rel, content] of Object.entries(
      makePluginFiles("git-echo", "1.2.0", "broken", true),
    )) {
      await writeFile(join(pubRepo.workPath, rel), content, "utf8");
    }
    await git(["add", "-A"], pubRepo.workPath);
    await git(["commit", "-m", "broken load"], pubRepo.workPath);
    await git(["push", pubRepo.barePath, "broken-upgrade"], pubRepo.workPath);

    // Private repo requiring HTTPS PAT
    const privRepo = await createPluginGitRepo(
      reposRoot,
      "git-private",
      makePluginFiles("git-private", "1.0.0", "private-ok"),
    );

    // Malicious repos: symlink + bundled slug spoof + missing plugin.json
    const symlinkRepo = await createPluginGitRepo(
      reposRoot,
      "git-symlink",
      makePluginFiles("git-symlink", "1.0.0", "bad"),
      { symlinkEntry: { link: "src/escape.txt", target: "/etc/hosts" } },
    );
    const spoofRepo = await createPluginGitRepo(
      reposRoot,
      "git-spoof",
      makePluginFiles("nats", "9.9.9", "spoof"),
    );
    const missingManifestRepo = await createPluginGitRepo(reposRoot, "git-no-manifest", {
      "README.md": "no manifest here\n",
    });

    const gitServer = await startGitHttpServer({
      repos: {
        "org/git-echo.git": { barePath: pubRepo.barePath },
        "org/git-private.git": {
          barePath: privRepo.barePath,
          auth: { user: "x-access-token", token: "synthetic-test-pat-value-987654" },
        },
        "org/git-symlink.git": { barePath: symlinkRepo.barePath },
        "org/git-spoof.git": { barePath: spoofRepo.barePath },
        "org/git-no-manifest.git": { barePath: missingManifestRepo.barePath },
      },
    });

    const sql = await createTestPgSql();
    const bus = createTestBus();
    const rt = await bootControlRuntime({
      dataDir,
      pluginsDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: false,
      allowLoopbackGit: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });

    try {
      const { cookie, client: ownerClient } = await bootstrapOwner(rt.url);

      // 1. Bearer owner token must be blocked (interactive owner session required for Git URL install)
      const minted = await ownerClient.call("tokens.create", {
        label: "owner-bearer-test",
        principalKind: "operator_token",
        profile: "owner",
      });
      const bearerClient = createThermiteClient({ baseUrl: rt.url, token: minted.token });
      await assert.rejects(
        () =>
          bearerClient.call("plugins.install", { source: `${gitServer.baseUrl}/org/git-echo.git` }),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // 2. Public Git URL install pinned to tag v1.0.0
      const installedV1 = await ownerClient.call("plugins.install", {
        source: `${gitServer.baseUrl}/org/git-echo.git`,
        ref: "v1.0.0",
      });
      assert.equal(installedV1.name, "git-echo");
      assert.equal(installedV1.version, "1.0.0");
      assert.equal(installedV1.installed, true);
      assert.equal(installedV1.commitSha, pubRepo.headSha);
      assert.equal(installedV1.reloadedLive, true);
      assert.equal(installedV1.restartRecommended, false);
      assert.equal(existsSync(join(dataDir, "plugins", "git-echo", "plugin.json")), true);
      assert.equal(existsSync(join(dataDir, "plugins", "git-echo", ".git")), false);

      // Live route mounted AND migration ran in plugin_git_echo schema
      const ping1 = await fetch(`${rt.url}/v1/plugins/git-echo/ping`);
      assert.equal(ping1.status, 200);
      const ping1Body = (await ping1.json()) as {
        ok: boolean;
        version: string;
        label: string;
        items: number;
      };
      assert.deepEqual(ping1Body, { ok: true, version: "1.0.0", label: "v1-tag", items: 0 });

      // Audit record written
      const auditRows = await sql<{ action: string; scope: Record<string, unknown> }>`
        SELECT action, scope FROM thermite_audit WHERE action = 'plugin.installed'
      `;
      assert.equal(auditRows.length, 1);
      assert.equal(auditRows[0]?.scope.pluginName, "git-echo");
      assert.equal(auditRows[0]?.scope.commitSha, pubRepo.headSha);

      // 3. Re-install default branch (1.1.0) updates live in place
      const installedV11 = await ownerClient.call("plugins.install", {
        source: `${gitServer.baseUrl}/org/git-echo.git`,
      });
      assert.equal(installedV11.version, "1.1.0");
      assert.equal(installedV11.commitSha, v11Sha);
      const ping2 = await fetch(`${rt.url}/v1/plugins/git-echo/ping`);
      assert.equal(ping2.status, 200);
      const ping2Body = (await ping2.json()) as { version: string; label: string };
      assert.equal(ping2Body.version, "1.1.0");
      assert.equal(ping2Body.label, "v11-main");

      // 4. Re-installing broken branch rolls back overlay AND keeps v1.1.0 live
      await assert.rejects(
        () =>
          ownerClient.call("plugins.install", {
            source: `${gitServer.baseUrl}/org/git-echo.git`,
            ref: "broken-upgrade",
          }),
        /intentional broken plugin load/,
      );
      const pingAfterRollback = await fetch(`${rt.url}/v1/plugins/git-echo/ping`);
      assert.equal(pingAfterRollback.status, 200);
      const rollbackBody = (await pingAfterRollback.json()) as { version: string };
      assert.equal(rollbackBody.version, "1.1.0");

      // 5. Private Git repo fails without credential, then succeeds via saved Setup › Git Credential
      await assert.rejects(
        () =>
          ownerClient.call("plugins.install", {
            source: `${gitServer.baseUrl}/org/git-private.git`,
          }),
        /git clone failed/i,
      );

      const credRes = await fetch(`${rt.url}/v1/git/credentials`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          name: "Loopback Test PAT",
          kind: "https_pat",
          host: "127.0.0.1",
          pathPrefix: "org",
          username: "x-access-token",
          token: "synthetic-test-pat-value-987654",
        }),
      });
      const credText = await credRes.text();
      assert.equal(credRes.status, 201, `create git credential failed: ${credText}`);
      const createdCred = JSON.parse(credText) as { credential: { id: string } };

      const installedPriv = await ownerClient.call("plugins.install", {
        source: `${gitServer.baseUrl}/org/git-private.git`,
        gitCredentialId: createdCred.credential.id,
      });
      assert.equal(installedPriv.name, "git-private");
      assert.equal(installedPriv.version, "1.0.0");
      assert.equal(installedPriv.reloadedLive, true);
      const privPing = await fetch(`${rt.url}/v1/plugins/git-private/ping`);
      assert.equal(privPing.status, 200);

      // Auto-matched saved credential works even without explicit gitCredentialId
      const installedPrivAuto = await ownerClient.call("plugins.install", {
        source: `${gitServer.baseUrl}/org/git-private.git`,
      });
      assert.equal(installedPrivAuto.name, "git-private");
      assert.equal(installedPrivAuto.reloadedLive, true);

      // 6. Security rejections: symlink, bundled slug spoof, missing plugin.json, insecure http, embedded creds, flag-injection ref, ref on non-Git slug
      await assert.rejects(
        () =>
          ownerClient.call("plugins.install", {
            source: `${gitServer.baseUrl}/org/git-symlink.git`,
          }),
        (err: unknown) =>
          isThermiteError(err) && err.code === "VALIDATION_ERROR" && /symlink/i.test(err.message),
      );
      await assert.rejects(
        () =>
          ownerClient.call("plugins.install", {
            source: `${gitServer.baseUrl}/org/git-spoof.git`,
          }),
        (err: unknown) =>
          isThermiteError(err) && err.code === "CONFLICT" && /bundled or core/i.test(err.message),
      );
      await assert.rejects(
        () =>
          ownerClient.call("plugins.install", {
            source: `${gitServer.baseUrl}/org/git-no-manifest.git`,
          }),
        (err: unknown) =>
          isThermiteError(err) &&
          err.code === "VALIDATION_ERROR" &&
          /plugin\.json/i.test(err.message),
      );
      await assert.rejects(
        () =>
          ownerClient.call("plugins.install", {
            source: "http://example.com/org/insecure-plugin.git",
          }),
        (err: unknown) =>
          isThermiteError(err) &&
          err.code === "VALIDATION_ERROR" &&
          /insecure http/i.test(err.message),
      );
      await assert.rejects(
        () =>
          ownerClient.call("plugins.install", {
            source: "https://user:secret@example.com/org/plugin.git",
          }),
        (err: unknown) =>
          isThermiteError(err) &&
          err.code === "VALIDATION_ERROR" &&
          /embedded credentials/i.test(err.message),
      );
      await assert.rejects(
        () =>
          ownerClient.call("plugins.install", {
            source: `${gitServer.baseUrl}/org/git-echo.git`,
            ref: "--upload-pack=evil",
          }),
        (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
      await assert.rejects(
        () =>
          ownerClient.call("plugins.install", {
            source: "net-wireguard",
            ref: "main",
          }),
        (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // 7. Listed in plugins.list and removable via plugins.uninstall (cleans overlay dir)
      const list = await ownerClient.call("plugins.list", {});
      assert.ok(list.plugins.some((p) => p.name === "git-echo" && p.enabled));
      assert.ok(list.plugins.some((p) => p.name === "git-private" && p.enabled));
      await ownerClient.call("plugins.uninstall", { pluginName: "git-private" });
      assert.equal(existsSync(join(dataDir, "plugins", "git-private")), false);
    } finally {
      await rt.close();
      await gitServer.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
