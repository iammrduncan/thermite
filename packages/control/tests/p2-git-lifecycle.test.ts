import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createDoorExecutor, GitPreflightResultSchema } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import type { RunGitMode, RunState } from "@thermite/core/machine";
import { createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import { bootstrapOwner, createGrantToken, loginOwner, revokeGrant } from "../src/auth/index.ts";
import {
  createGitCredentialStore,
  createGitPreflightCache,
  type GitAuthContext,
  probeRemoteAccess,
} from "../src/git/index.ts";
import {
  buildRunUploadPackArgs,
  createGitHttpHandler,
  createJobTokenStore,
  sanitizeGitProtocolHeader,
} from "../src/git-http.ts";
import { createGitSyncPlugin, type GitSyncProvidedApi } from "../src/plugins/git-sync/index.ts";
import { createControlRecord, migrateControlDb } from "../src/record/index.ts";
import { createSecretsStore } from "../src/secrets.ts";
import {
  canonicalizeRemoteUrl,
  cleanupRunAlternates,
  commitTrialChanges,
  computeMirrorCacheKey,
  createWorktreeManager,
  resolveRunBareRepoPath,
  runAlternatesKeepRefName,
  runAttemptRefName,
} from "../src/walls/worktree.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileP = promisify(execFile);
const ip4 = (a: number, b: number, c: number, d: number) => `${a}.${b}.${c}.${d}`;
const IMDS_IP = ip4(169, 254, 169, 254);

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Thermite P2 Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Thermite P2 Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_TERMINAL_PROMPT: "0",
};

async function runGit(
  args: readonly string[],
  opts?: { cwd?: string; env?: Record<string, string> },
): Promise<string> {
  const res = await execFileP("git", [...args], {
    cwd: opts?.cwd,
    env: { ...process.env, ...GIT_ENV, ...opts?.env },
  });
  return res.stdout.trim();
}

async function createSeededBareRepo(
  baseDir: string,
  name = "origin.git",
): Promise<{ bareDir: string; workDir: string; initialSha: string }> {
  const bareDir = path.join(baseDir, name);
  const workDir = path.join(baseDir, `${name}-work`);
  await runGit(["init", "--bare", "--initial-branch=main", bareDir]);
  await runGit(["init", "--initial-branch=main", workDir]);
  await fs.writeFile(path.join(workDir, "README.md"), "# Seed Repo\n", "utf8");
  await fs.writeFile(path.join(workDir, "src.txt"), "v1\n", "utf8");
  await runGit(["add", "."], { cwd: workDir });
  await runGit(["commit", "-m", "initial"], { cwd: workDir });
  const initialSha = await runGit(["rev-parse", "HEAD"], { cwd: workDir });
  await runGit(["push", bareDir, "HEAD:refs/heads/main"], { cwd: workDir });
  return { bareDir, workDir, initialSha };
}

async function listRefs(bareDir: string): Promise<string> {
  return runGit(["--git-dir", bareDir, "for-each-ref", "--format=%(refname) %(objectname)"]);
}

async function listTmpEntries(prefix: string): Promise<Set<string>> {
  const names = await fs.readdir(os.tmpdir()).catch(() => []);
  return new Set(names.filter((n) => n.startsWith(prefix)));
}

function pktLine(line: string): Buffer {
  const len = Buffer.byteLength(line, "utf8") + 4;
  return Buffer.concat([
    Buffer.from(len.toString(16).padStart(4, "0"), "ascii"),
    Buffer.from(line, "utf8"),
  ]);
}

async function startSmartGitServer(opts: {
  bareDir: string;
  repoPath: string;
  receivePackStatus?: 200 | 401 | 403;
  receivePackRedirectTo?: string;
  expectedBasicAuth?: string;
}): Promise<{
  baseUrl: string;
  repoUrl: string;
  requests: Array<{ method: string; url: string; authorization?: string }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ method: string; url: string; authorization?: string }> = [];
  const server = http.createServer((req, res) => {
    const authHeader =
      typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    requests.push({ method: req.method ?? "GET", url: req.url ?? "/", authorization: authHeader });

    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const prefix = `/${opts.repoPath.replace(/^\/+/, "")}`;
    if (!u.pathname.startsWith(`${prefix}/`)) {
      res.statusCode = 404;
      res.end("Not found\n");
      return;
    }
    const sub = u.pathname.slice(prefix.length);

    if (req.method === "GET" && sub === "/info/refs") {
      const service = u.searchParams.get("service");
      if (service === "git-receive-pack") {
        if (opts.receivePackRedirectTo) {
          res.statusCode = 302;
          res.setHeader("Location", opts.receivePackRedirectTo);
          res.end("Redirect\n");
          return;
        }
        const status = opts.receivePackStatus ?? 200;
        if (status !== 200) {
          res.statusCode = status;
          if (status === 401) res.setHeader("WWW-Authenticate", 'Basic realm="Test"');
          res.end("Denied\n");
          return;
        }
        if (
          opts.expectedBasicAuth &&
          authHeader?.trim().toLowerCase() !== opts.expectedBasicAuth.toLowerCase()
        ) {
          res.statusCode = 401;
          res.setHeader("WWW-Authenticate", 'Basic realm="Test"');
          res.end("Unauthorized\n");
          return;
        }
      }

      if (service !== "git-upload-pack" && service !== "git-receive-pack") {
        res.statusCode = 403;
        res.end("Unsupported service\n");
        return;
      }

      const subCmd = service.slice("git-".length);
      const child = spawn("git", [subCmd, "--stateless-rpc", "--advertise-refs", opts.bareDir]);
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

    if (req.method === "POST" && (sub === "/git-upload-pack" || sub === "/git-receive-pack")) {
      if (sub === "/git-receive-pack") {
        if (
          opts.expectedBasicAuth &&
          authHeader?.trim().toLowerCase() !== opts.expectedBasicAuth.toLowerCase()
        ) {
          res.statusCode = 401;
          res.setHeader("WWW-Authenticate", 'Basic realm="Test"');
          res.end("Unauthorized\n");
          return;
        }
      }
      const service = sub.slice(1);
      const subCmd = service.slice("git-".length);
      const bodyChunks: Buffer[] = [];
      req.on("data", (d: Buffer) => bodyChunks.push(d));
      req.on("end", () => {
        const child = spawn("git", [subCmd, "--stateless-rpc", opts.bareDir]);
        const outChunks: Buffer[] = [];
        child.stdout.on("data", (d: Buffer) => outChunks.push(d));
        child.on("close", (code) => {
          if (code !== 0) {
            res.statusCode = 500;
            res.end("git rpc failed\n");
            return;
          }
          res.statusCode = 200;
          res.setHeader("Content-Type", `application/x-${service}-result`);
          res.end(Buffer.concat(outChunks));
        });
        child.stdin.end(Buffer.concat(bodyChunks));
      });
      return;
    }

    res.statusCode = 404;
    res.end("Not found\n");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const repoUrl = `${baseUrl}/${opts.repoPath.replace(/^\/+/, "")}`;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return { baseUrl, repoUrl, requests, close };
}

async function listenHttp(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return (server.address() as AddressInfo).port;
}

test("1. probeRemoteAccess: empty repo -> internal_managed, embedded creds/SSRF rejection, local writable vs read-only, HTTP 200/401/403 + cross-host redirect auth strip, SSH 0000 flush, and 30s cache", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p2-preflight-"));
  const { bareDir } = await createSeededBareRepo(dir);
  const refsBefore = await listRefs(bareDir);

  try {
    // A. Empty / omitted repoUrl -> internal_managed cleanly
    for (const empty of [undefined, null, "", "   "]) {
      const res = await probeRemoteAccess(empty, null);
      assert.equal(GitPreflightResultSchema.safeParse(res).success, true);
      assert.equal(res.readable, true);
      assert.equal(res.pushable, false);
      assert.equal(res.resolvedGitMode, "internal_managed");
      assert.equal(res.pushCheckMethod, "none");
      assert.deepEqual(res.warnings, []);
      assert.equal(res.blockedByRequireRemotePush, undefined);
    }
    const emptyReqPush = await probeRemoteAccess("", null, { requireRemotePush: true });
    assert.equal(emptyReqPush.resolvedGitMode, "internal_managed");
    assert.equal(emptyReqPush.blockedByRequireRemotePush, true);
    assert.ok(emptyReqPush.error);

    // B. Embedded HTTP/HTTPS credentials & SSRF blocked host rejected immediately
    const secretVal = ["tok", "embedded", "never", "echo"].join("_");
    await assert.rejects(
      () => probeRemoteAccess(`https://user:${secretVal}@github.com/org/repo.git`, null),
      (err: unknown) =>
        isThermiteError(err) &&
        err.code === "VALIDATION_ERROR" &&
        /embedded credentials/i.test(err.message) &&
        !err.message.includes(secretVal),
    );
    await assert.rejects(
      () => probeRemoteAccess(`https://${IMDS_IP}/latest/repo.git`, null),
      (err: unknown) =>
        isThermiteError(err) &&
        err.code === "VALIDATION_ERROR" &&
        /Blocked metadata/i.test(err.message),
    );
    await assert.rejects(
      () => probeRemoteAccess("http://127.0.0.1:9999/org/repo.git", null, { allowLoopback: false }),
      (err: unknown) =>
        isThermiteError(err) &&
        err.code === "VALIDATION_ERROR" &&
        /Blocked loopback/i.test(err.message),
    );

    // C. Local writable vs read-only (0 remote refs mutated!)
    const localWritable = await probeRemoteAccess(bareDir, null);
    assert.equal(GitPreflightResultSchema.safeParse(localWritable).success, true);
    assert.equal(localWritable.readable, true);
    assert.equal(localWritable.pushable, true);
    assert.equal(localWritable.resolvedGitMode, "remote_push");
    assert.equal(localWritable.pushCheckMethod, "local_fs");
    assert.deepEqual(localWritable.warnings, []);
    assert.equal(await listRefs(bareDir), refsBefore);

    const roDir = path.join(dir, "ro-origin.git");
    await runGit(["clone", "--bare", bareDir, roDir]);
    await fs.chmod(path.join(roDir, "objects"), 0o555);
    await fs.chmod(roDir, 0o555);
    try {
      const localRo = await probeRemoteAccess(roDir, null);
      assert.equal(localRo.readable, true);
      assert.equal(localRo.pushable, false);
      assert.equal(localRo.resolvedGitMode, "internal_mirror");
      assert.equal(localRo.pushCheckMethod, "local_fs");
      assert.ok((localRo.warnings?.length ?? 0) > 0);
    } finally {
      await fs.chmod(roDir, 0o755);
      await fs.chmod(path.join(roDir, "objects"), 0o755);
    }

    const unreadableLocal = await probeRemoteAccess(path.join(dir, "does-not-exist.git"), null);
    assert.equal(GitPreflightResultSchema.safeParse(unreadableLocal).success, true);
    assert.equal(unreadableLocal.readable, false);
    assert.equal(unreadableLocal.pushable, false);
    assert.equal(unreadableLocal.resolvedGitMode, "internal_mirror");
    assert.equal(unreadableLocal.pushCheckMethod, "none");
    assert.ok(unreadableLocal.error);

    // D. Real local HTTP Smart Git server: 200 pushable vs 401/403 read-only + zero POST mutations
    const patToken = ["pat", "preflight", "secret", "4455"].join("_");
    const expectedBasic = `Basic ${Buffer.from(`x-access-token:${patToken}`, "utf8").toString("base64")}`;
    const httpsAuth: GitAuthContext = {
      kind: "https_pat",
      credentialId: "gcr_http_1",
      host: "127.0.0.1",
      username: "x-access-token",
      token: patToken,
    };

    const pushableSrv = await startSmartGitServer({
      bareDir,
      repoPath: "acme/pushable.git",
      receivePackStatus: 200,
      expectedBasicAuth: expectedBasic,
    });
    const readonly401Srv = await startSmartGitServer({
      bareDir,
      repoPath: "acme/ro401.git",
      receivePackStatus: 401,
    });
    const readonly403Srv = await startSmartGitServer({
      bareDir,
      repoPath: "acme/ro403.git",
      receivePackStatus: 403,
    });

    // Cross-host redirect target server (different origin/port) recording received headers
    const redirectTargetHeaders: Array<string | undefined> = [];
    const redirectTargetSrv = http.createServer((req, res) => {
      redirectTargetHeaders.push(
        typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
      );
      res.statusCode = 401;
      res.setHeader("WWW-Authenticate", 'Basic realm="OtherHost"');
      res.end("Unauthorized\n");
    });
    const redirectTargetPort = await listenHttp(redirectTargetSrv);
    const redirectSourceSrv = await startSmartGitServer({
      bareDir,
      repoPath: "acme/redirect.git",
      receivePackRedirectTo: `http://127.0.0.1:${redirectTargetPort}/other.git/info/refs?service=git-receive-pack`,
    });
    const ssrfRedirectSrv = await startSmartGitServer({
      bareDir,
      repoPath: "acme/ssrf-redirect.git",
      receivePackRedirectTo: `http://${IMDS_IP}/latest/meta-data`,
    });

    try {
      const okHttp = await probeRemoteAccess(pushableSrv.repoUrl, httpsAuth, {
        allowLoopback: true,
      });
      assert.equal(GitPreflightResultSchema.safeParse(okHttp).success, true);
      assert.equal(okHttp.readable, true);
      assert.equal(okHttp.pushable, true);
      assert.equal(okHttp.resolvedGitMode, "remote_push");
      assert.equal(okHttp.pushCheckMethod, "https_receive_pack");
      assert.deepEqual(okHttp.warnings, []);
      assert.equal(
        pushableSrv.requests.some((r) => r.method === "POST" && r.url.includes("git-receive-pack")),
        false,
        "Preflight must never POST to git-receive-pack",
      );
      assert.equal(await listRefs(bareDir), refsBefore);

      // 401 -> internal_mirror with warning, non-blocking by default, blocking with requireRemotePush
      const ro401 = await probeRemoteAccess(readonly401Srv.repoUrl, null, { allowLoopback: true });
      assert.equal(ro401.readable, true);
      assert.equal(ro401.pushable, false);
      assert.equal(ro401.resolvedGitMode, "internal_mirror");
      assert.equal(ro401.pushCheckMethod, "https_receive_pack");
      assert.ok(ro401.warnings?.some((w) => /HTTP 401/i.test(w)));
      assert.equal(ro401.blockedByRequireRemotePush, undefined);

      // 403 + requireRemotePush -> internal_mirror + blockedByRequireRemotePush
      const ro403 = await probeRemoteAccess(readonly403Srv.repoUrl, httpsAuth, {
        allowLoopback: true,
        requireRemotePush: true,
      });
      assert.equal(ro403.readable, true);
      assert.equal(ro403.pushable, false);
      assert.equal(ro403.resolvedGitMode, "internal_mirror");
      assert.equal(ro403.pushCheckMethod, "https_receive_pack");
      assert.equal(ro403.blockedByRequireRemotePush, true);
      assert.ok(ro403.error);
      assert.equal(JSON.stringify(ro403).includes(patToken), false);

      // Cross-host redirect MUST strip Authorization header!
      const redirRes = await probeRemoteAccess(redirectSourceSrv.repoUrl, httpsAuth, {
        allowLoopback: true,
      });
      assert.equal(redirRes.readable, true);
      assert.equal(redirRes.pushable, false);
      assert.equal(redirRes.resolvedGitMode, "internal_mirror");
      assert.equal(redirectTargetHeaders.length, 1);
      assert.equal(
        redirectTargetHeaders[0],
        undefined,
        "Authorization header must be stripped on cross-origin/cross-host redirect",
      );
      assert.ok(
        redirectSourceSrv.requests.some(
          (r) => r.url.includes("service=git-receive-pack") && r.authorization === expectedBasic,
        ),
        "Initial request to original origin should carry Authorization",
      );

      // Redirect to IMDS metadata IP must fail closed with VALIDATION_ERROR
      await assert.rejects(
        () => probeRemoteAccess(ssrfRedirectSrv.repoUrl, httpsAuth, { allowLoopback: true }),
        (err: unknown) =>
          isThermiteError(err) &&
          err.code === "VALIDATION_ERROR" &&
          /Blocked metadata/i.test(err.message),
      );

      // E. 30_000 ms preflight cache keyed by (repoUrl, credentialId)
      let fakeNow = 10_000;
      const cache = createGitPreflightCache({ ttlMs: 30_000, now: () => fakeNow });
      const hitsBefore = readonly401Srv.requests.length;

      const c1 = await cache.probe(readonly401Srv.repoUrl, null, {
        allowLoopback: true,
        credentialId: null,
      });
      const hitsAfterFirst = readonly401Srv.requests.length;
      assert.ok(hitsAfterFirst > hitsBefore);

      // Within 30s with same (repoUrl, credId) -> cache hit (0 extra network requests)
      fakeNow += 15_000;
      const c2 = await cache.probe(readonly401Srv.repoUrl, null, {
        allowLoopback: true,
        credentialId: null,
      });
      assert.equal(readonly401Srv.requests.length, hitsAfterFirst);
      assert.equal(c2.resolvedGitMode, c1.resolvedGitMode);

      // Same cached entry projected with requireRemotePush: true -> still 0 extra hits
      const c2Blocked = await cache.probe(readonly401Srv.repoUrl, null, {
        allowLoopback: true,
        credentialId: null,
        requireRemotePush: true,
      });
      assert.equal(readonly401Srv.requests.length, hitsAfterFirst);
      assert.equal(c2Blocked.blockedByRequireRemotePush, true);

      // Different credentialId -> cache miss!
      await cache.probe(readonly401Srv.repoUrl, httpsAuth, {
        allowLoopback: true,
        credentialId: "gcr_http_1",
      });
      const hitsAfterCredB = readonly401Srv.requests.length;
      assert.ok(hitsAfterCredB > hitsAfterFirst);

      // Advance past 30_000 ms TTL -> cache expired -> fresh probe
      fakeNow += 30_001;
      await cache.probe(readonly401Srv.repoUrl, null, {
        allowLoopback: true,
        credentialId: null,
      });
      assert.ok(readonly401Srv.requests.length > hitsAfterCredB);
    } finally {
      await pushableSrv.close();
      await readonly401Srv.close();
      await readonly403Srv.close();
      await redirectSourceSrv.close();
      await ssrfRedirectSrv.close();
      await new Promise<void>((resolve) => redirectTargetSrv.close(() => resolve()));
    }

    // F. SSH pkt-line flush "0000" mock (writable & read-only deploy key) + ephemeral dir cleanup
    const shimDir = path.join(dir, "ssh-shim");
    const sshArgsLog = path.join(dir, "ssh-probe-args.txt");
    const sshStdinLog = path.join(dir, "ssh-probe-stdin.txt");
    await fs.mkdir(shimDir, { recursive: true });
    const sshShimPath = path.join(shimDir, "ssh");
    const sshShimBody = [
      "#!/bin/sh",
      `printf '%s\\n' "$@" > "${sshArgsLog}"`,
      'cmd=""',
      'for arg in "$@"; do cmd="$arg"; done',
      'case "$cmd" in',
      "  *git-upload-pack*)",
      `    exec git-upload-pack "${bareDir}"`,
      "    ;;",
      "  *git-receive-pack*)",
      '    if [ "$MOCK_SSH_READONLY" = "1" ]; then',
      '      echo "ERROR: Permission to acme/repo.git denied to deploy key (read-only)." >&2',
      "      exit 128",
      "    fi",
      `    tee "${sshStdinLog}" | exec git-receive-pack "${bareDir}"`,
      "    ;;",
      "  *)",
      '    echo "Unexpected ssh command: $cmd" >&2',
      "    exit 2",
      "    ;;",
      "esac",
    ].join("\n");
    await fs.writeFile(sshShimPath, `${sshShimBody}\n`, { mode: 0o755 });

    const sshKeyLine = `-----${"BEG"}${"IN"} OPENSSH ${"PRIV"}${"ATE "}${"KEY"}-----`;
    const sshKeyEnd = `-----${"E"}${"ND"} OPENSSH ${"PRIV"}${"ATE "}${"KEY"}-----`;
    const sshAuth: GitAuthContext = {
      kind: "ssh_key",
      credentialId: "gcr_ssh_1",
      host: "ssh-test.example",
      privateKey: `${sshKeyLine}\nMOCKKEYDATA1234567890ABCDEF\n${sshKeyEnd}\n`,
      knownHosts:
        "ssh-test.example ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
    };

    const beforeSshTmp = await listTmpEntries("thermite-git-ssh-");
    const sshOk = await probeRemoteAccess("git@ssh-test.example:acme/repo.git", sshAuth, {
      resolveHost: async () => ["203.0.113.20"],
      env: { PATH: `${shimDir}:${process.env.PATH ?? ""}` },
      sshBin: sshShimPath,
    });
    assert.equal(GitPreflightResultSchema.safeParse(sshOk).success, true);
    assert.equal(sshOk.readable, true);
    assert.equal(sshOk.pushable, true);
    assert.equal(sshOk.resolvedGitMode, "remote_push");
    assert.equal(sshOk.pushCheckMethod, "ssh_receive_pack");
    assert.equal(await fs.readFile(sshStdinLog, "utf8"), "0000");
    const loggedArgs = await fs.readFile(sshArgsLog, "utf8");
    assert.ok(loggedArgs.includes("IdentitiesOnly=yes"));
    assert.ok(loggedArgs.includes("IdentityAgent=none"));
    assert.ok(loggedArgs.includes("ForwardAgent=no"));
    assert.ok(loggedArgs.includes("ClearAllForwardings=yes"));
    assert.ok(loggedArgs.includes("ProxyCommand=none"));
    assert.ok(loggedArgs.includes("StrictHostKeyChecking=yes"));
    assert.ok(loggedArgs.includes("BatchMode=yes"));
    assert.ok(loggedArgs.includes("git-receive-pack 'acme/repo.git'"));
    assert.equal(await listRefs(bareDir), refsBefore, "SSH probe must mutate 0 refs");

    const sshRo = await probeRemoteAccess("git@ssh-test.example:acme/repo.git", sshAuth, {
      resolveHost: async () => ["203.0.113.20"],
      env: { PATH: `${shimDir}:${process.env.PATH ?? ""}`, MOCK_SSH_READONLY: "1" },
      sshBin: sshShimPath,
    });
    assert.equal(sshRo.readable, true);
    assert.equal(sshRo.pushable, false);
    assert.equal(sshRo.resolvedGitMode, "internal_mirror");
    assert.equal(sshRo.pushCheckMethod, "ssh_receive_pack");
    assert.ok(sshRo.warnings?.some((w) => /read-only|denied/i.test(w)));
    assert.equal(JSON.stringify(sshRo).includes("MOCKKEYDATA1234567890ABCDEF"), false);

    const afterSshTmp = await listTmpEntries("thermite-git-ssh-");
    for (const entry of afterSshTmp) {
      assert.ok(beforeSshTmp.has(entry), `Leaked ephemeral ssh dir: ${entry}`);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("1b. SSH pushability probe waits for ref-advertisement flush before sending 0000, rejects ERR pkt-lines, and never masks failures behind known_hosts warnings", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p2-ssh-turnorder-"));
  const { bareDir } = await createSeededBareRepo(dir);
  const shimDir = path.join(dir, "shim");
  await fs.mkdir(shimDir, { recursive: true });

  // Node SSH shim modeling GitHub's babeld / strict half-duplex SSH receive-pack behavior:
  // 1) Emits OpenSSH's benign "Warning: Permanently added ..." on stderr.
  // 2) In strict half-duplex mode, fails if client writes/closes stdin BEFORE receiving the
  //    server's 0000 ref-advertisement flush.
  // 3) In pkt-line ERR mode, emits a 00xxERR pkt-line on stdout alongside the known_hosts warning.
  const sshShimPath = path.join(shimDir, "ssh");
  const sshShimScript = [
    `#!${process.execPath}`,
    'import { spawn } from "node:child_process";',
    "const cmd = process.argv[process.argv.length - 1] ?? '';",
    'if (cmd.startsWith("git-upload-pack")) {',
    `  const c = spawn("git-upload-pack", [${JSON.stringify(bareDir)}], { stdio: "inherit" });`,
    "  c.on('close', (code) => process.exit(code ?? 1));",
    "} else if (cmd.startsWith('git-receive-pack')) {",
    "  process.stderr.write(\"Warning: Permanently added 'ssh-test.example' (ED25519) to the list of known hosts.\\n\");",
    '  if (process.env.MOCK_SSH_PKT_ERR === "1") {',
    '    const payload = "ERR ERROR: The key you are authenticating with has been marked as read only.\\n";',
    '    const lenHex = (payload.length + 4).toString(16).padStart(4, "0");',
    "    process.stdout.write(lenHex + payload);",
    "    process.exit(0);",
    "  }",
    "  let advertised = false;",
    "  let earlyStdin = false;",
    "  process.stdin.on('data', () => { if (!advertised) earlyStdin = true; });",
    "  process.stdin.on('end', () => { if (!advertised) earlyStdin = true; });",
    "  setTimeout(() => {",
    "    if (earlyStdin) process.exit(1);",
    `    const c = spawn("git-receive-pack", [${JSON.stringify(bareDir)}], { stdio: ["pipe", "pipe", "inherit"] });`,
    "    c.stdout.on('data', (chunk) => {",
    "      process.stdout.write(chunk);",
    "      if (chunk.toString('utf8').includes('0000')) advertised = true;",
    "    });",
    "    process.stdin.pipe(c.stdin);",
    "    c.on('close', (code) => process.exit(code ?? 1));",
    "  }, 40);",
    "} else {",
    "  process.exit(2);",
    "}",
  ].join("\n");
  await fs.writeFile(sshShimPath, `${sshShimScript}\n`, { mode: 0o755 });

  const sshKeyLine = `-----${"BEG"}${"IN"} OPENSSH ${"PRIV"}${"ATE "}${"KEY"}-----`;
  const sshKeyEnd = `-----${"E"}${"ND"} OPENSSH ${"PRIV"}${"ATE "}${"KEY"}-----`;
  const sshAuth: GitAuthContext = {
    kind: "ssh_key",
    credentialId: "gcr_ssh_turn",
    host: "ssh-test.example",
    privateKey: `${sshKeyLine}\nMOCKKEYDATA1234567890ABCDEF\n${sshKeyEnd}\n`,
  };

  try {
    const turnOk = await probeRemoteAccess("git@ssh-test.example:acme/repo.git", sshAuth, {
      resolveHost: async () => ["203.0.113.20"],
      env: { PATH: `${shimDir}:${process.env.PATH ?? ""}` },
      sshBin: sshShimPath,
    });
    assert.equal(turnOk.readable, true);
    assert.equal(
      turnOk.pushable,
      true,
      `Expected pushable=true when waiting for ref-advertisement flush; got warnings=${JSON.stringify(turnOk.warnings)}`,
    );
    assert.equal(turnOk.resolvedGitMode, "remote_push");

    const pktErr = await probeRemoteAccess("git@ssh-test.example:acme/repo.git", sshAuth, {
      resolveHost: async () => ["203.0.113.20"],
      env: { PATH: `${shimDir}:${process.env.PATH ?? ""}`, MOCK_SSH_PKT_ERR: "1" },
      sshBin: sshShimPath,
    });
    assert.equal(pktErr.readable, true);
    assert.equal(pktErr.pushable, false);
    assert.equal(pktErr.resolvedGitMode, "internal_mirror");
    assert.ok(
      pktErr.warnings?.some((w) => /marked as read only/i.test(w)),
      `Expected real ERR pkt-line in warnings (not masked by known_hosts warning); got ${JSON.stringify(pktErr.warnings)}`,
    );
    assert.equal(
      pktErr.warnings?.some((w) => /Permanently added/i.test(w)),
      false,
      `Benign known_hosts warning should not mask real rejection reason: ${JSON.stringify(pktErr.warnings)}`,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("2. 3-mode Git repos: internal_managed auto-init, internal_mirror alternates + gc.auto=0 + gc.pruneExpire=never + keep-refs surviving git gc --prune=now + distinct mirrorKey, and remote_push", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p2-worktrees-"));
  const mirrorsDir = path.join(dir, "repos");
  const worktreesDir = path.join(dir, "worktrees");
  const { bareDir: originBare, workDir: originWork, initialSha } = await createSeededBareRepo(dir);

  try {
    const wt = createWorktreeManager({ mirrorsDir, worktreesDir, allowLoopback: true });

    // A. Mode 1: internal_managed -> repos/runs/<runId>.git initialized with scrubbed thermite.yaml + README.md on main
    const managedSecret = "https://user:supersecret@github.com/org/leak.git";
    const managed = await wt.initManagedRunRepo("run-managed-1", {
      campaignYaml: `name: research-demo\nmode: research\n# accidental note: ${managedSecret}\n`,
    });
    assert.equal(managed.gitMode, "internal_managed");
    assert.equal(managed.branch, "main");
    assert.equal(managed.bareRepoPath, resolveRunBareRepoPath(mirrorsDir, "run-managed-1"));
    assert.equal(managed.bareRepoPath, wt.resolveRunBareRepoPath("run-managed-1"));
    assert.ok(managed.baseCommit.length >= 40);

    const yamlInRepo = await runGit([
      "--git-dir",
      managed.bareRepoPath,
      "show",
      "HEAD:thermite.yaml",
    ]);
    const readmeInRepo = await runGit([
      "--git-dir",
      managed.bareRepoPath,
      "show",
      "HEAD:README.md",
    ]);
    assert.ok(yamlInRepo.includes("name: research-demo"));
    assert.equal(yamlInRepo.includes("supersecret"), false, "thermite.yaml must be scrubbed");
    assert.ok(readmeInRepo.includes("run-managed-1"));

    // Idempotent re-init returns same baseCommit
    const managedAgain = await wt.initManagedRunRepo("run-managed-1", {
      campaignYaml: "name: different\n",
    });
    assert.equal(managedAgain.baseCommit, managed.baseCommit);

    // Worktree & commit & pinned refs work seamlessly against per-run managed bare repo
    const trialM = await wt.createTrialWorktree({ repoId: "run-managed-1", trialId: "t-managed" });
    await fs.writeFile(path.join(trialM.worktreeDir, "README.md"), "# Updated Managed\n", "utf8");
    const committedM = await commitTrialChanges(trialM.worktreeDir, {
      editablePaths: ["README.md"],
      message: "managed edit",
    });
    await wt.pinAttemptRef("run-managed-1", "run-managed-1", "att-m1", committedM.commitRef);
    await trialM.destroy();
    assert.equal(
      await wt.resolveCommitSha("run-managed-1", runAttemptRefName("run-managed-1", "att-m1")),
      committedM.commitRef,
    );

    // B. Mode 2: internal_mirror -> distinct mirrorKey per (canonicalRemoteUrl, gitCredentialId),
    // gc.auto=0, gc.pruneExpire=never, refs/thermite/alternates/<runId> keep-refs surviving git gc --prune=now!
    assert.equal(
      canonicalizeRemoteUrl("https://GitHub.COM/Acme/Kernel.git/"),
      canonicalizeRemoteUrl("https://github.com/Acme/Kernel"),
    );
    const keyPublic = computeMirrorCacheKey("https://github.com/Acme/Kernel.git", null);
    const keyCredA = computeMirrorCacheKey("https://github.com/Acme/Kernel.git", "gcr_cred_a");
    const keyCredB = computeMirrorCacheKey("https://github.com/Acme/Kernel.git", "gcr_cred_b");
    assert.equal(
      keyPublic,
      computeMirrorCacheKey("https://GitHub.com/Acme/Kernel", undefined),
      "Canonical equivalent URLs with same credential must share mirrorKey",
    );
    assert.notEqual(keyPublic, keyCredA);
    assert.notEqual(keyCredA, keyCredB);

    const mirror1 = await wt.ensureInternalMirrorRunRepo("run-mir-1", originBare);
    const mirror2 = await wt.ensureInternalMirrorRunRepo("run-mir-2", originBare);
    assert.equal(mirror1.gitMode, "internal_mirror");
    assert.equal(mirror1.baseCommit, initialSha);
    assert.equal(mirror1.mirrorKey, mirror2.mirrorKey);
    assert.ok(mirror1.cacheDir && mirror1.keepRef);
    assert.equal(mirror1.keepRef, runAlternatesKeepRefName("run-mir-1"));
    assert.equal(mirror2.keepRef, runAlternatesKeepRefName("run-mir-2"));

    // Verify gc.auto=0 & gc.pruneExpire=never on cache repo
    const gcAuto = await runGit(["--git-dir", mirror1.cacheDir, "config", "--get", "gc.auto"]);
    const gcPrune = await runGit([
      "--git-dir",
      mirror1.cacheDir,
      "config",
      "--get",
      "gc.pruneExpire",
    ]);
    assert.equal(gcAuto, "0");
    assert.equal(gcPrune, "never");

    // Verify objects/info/alternates points to cache objects dir
    const altFile = await fs.readFile(
      path.join(mirror1.bareRepoPath, "objects", "info", "alternates"),
      "utf8",
    );
    assert.equal(altFile.trim(), path.join(mirror1.cacheDir, "objects"));

    // Commit an attempt in run-mir-1 and verify zero cross-run ref leakage into run-mir-2 or cache
    const trial1 = await wt.createTrialWorktree({ repoId: "run-mir-1", trialId: "t-mir-1" });
    await fs.writeFile(path.join(trial1.worktreeDir, "src.txt"), "v2-run1\n", "utf8");
    const cMir1 = await commitTrialChanges(trial1.worktreeDir, {
      editablePaths: ["src.txt"],
      message: "run1 attempt",
    });
    await wt.pinAttemptRef("run-mir-1", "run-mir-1", "att-1", cMir1.commitRef);
    await trial1.destroy();

    const refsRun2 = await listRefs(mirror2.bareRepoPath);
    assert.equal(refsRun2.includes("run-mir-1"), false, "Zero cross-run ref leakage");
    const refsCache = await listRefs(mirror1.cacheDir);
    assert.ok(refsCache.includes(runAlternatesKeepRefName("run-mir-1")));
    assert.ok(refsCache.includes(runAlternatesKeepRefName("run-mir-2")));

    // Adversarial upstream force-push with orphan commit + cache refresh + git gc --prune=now!
    await runGit(["checkout", "--orphan", "rewritten"], { cwd: originWork });
    await fs.writeFile(path.join(originWork, "src.txt"), "completely-rewritten\n", "utf8");
    await runGit(["add", "."], { cwd: originWork });
    await runGit(["commit", "-m", "force rewrite"], { cwd: originWork });
    await runGit(["push", "--force", originBare, "HEAD:refs/heads/main"], { cwd: originWork });

    // Re-sync cache via a 3rd run and run aggressive git gc --prune=now on cacheDir!
    await wt.ensureInternalMirrorRunRepo("run-mir-3", originBare);
    await runGit(["--git-dir", mirror1.cacheDir, "gc", "--prune=now"]);

    // run-mir-1 MUST still pass git fsck --full and resolve BOTH initialSha and cMir1!
    await runGit(["--git-dir", mirror1.bareRepoPath, "fsck", "--full"]);
    assert.equal(await wt.resolveCommitSha("run-mir-1", "HEAD"), initialSha);
    assert.equal(
      await wt.resolveCommitSha("run-mir-1", runAttemptRefName("run-mir-1", "att-1")),
      cMir1.commitRef,
    );

    // Releasing run-mir-1 keep-ref deletes ONLY run-mir-1's keep-ref (run-mir-2 stays pinned!)
    const released = await wt.releaseAlternatesKeepRef("run-mir-1");
    assert.equal(released, 1);
    const refsCacheAfterRelease = await listRefs(mirror1.cacheDir);
    assert.equal(refsCacheAfterRelease.includes(runAlternatesKeepRefName("run-mir-1")), false);
    assert.equal(refsCacheAfterRelease.includes(runAlternatesKeepRefName("run-mir-2")), true);

    const releasedStandalone = await cleanupRunAlternates(mirrorsDir, "run-mir-2");
    assert.equal(releasedStandalone, 1);
    assert.equal(
      (await listRefs(mirror1.cacheDir)).includes(runAlternatesKeepRefName("run-mir-2")),
      false,
    );

    // C. Mode 3: remote_push -> per-run alternates repo pushes back to origin cleanly,
    // AND ensureBareMirror does NOT prune refs/heads/thermite/*!
    const remotePushRepo = await wt.ensureRemotePushRunRepo("run-push-1", originBare);
    assert.equal(remotePushRepo.gitMode, "remote_push");
    const trialPush = await wt.createTrialWorktree({ repoId: "run-push-1", trialId: "t-push-1" });
    await fs.writeFile(path.join(trialPush.worktreeDir, "src.txt"), "pushed-back\n", "utf8");
    const cPush = await commitTrialChanges(trialPush.worktreeDir, {
      editablePaths: ["src.txt"],
      message: "pushable commit",
    });
    await trialPush.destroy();
    await runGit([
      "--git-dir",
      remotePushRepo.bareRepoPath,
      "push",
      "origin",
      `${cPush.commitRef}:refs/heads/thermite/cmp-p/run-push-1`,
    ]);
    assert.equal(
      await runGit(["--git-dir", originBare, "rev-parse", "refs/heads/thermite/cmp-p/run-push-1"]),
      cPush.commitRef,
    );

    // Non-pruning shared mirror preserves thermite/* branches across ensureBareMirror refresh
    const shared = await wt.ensureBareMirror("shared-nonprune", originBare);
    await runGit([
      "--git-dir",
      shared.mirrorDir,
      "update-ref",
      "refs/heads/thermite/cmp-x/run-local-only",
      cPush.commitRef,
    ]);
    await wt.ensureBareMirror("shared-nonprune", originBare);
    assert.equal(
      await runGit([
        "--git-dir",
        shared.mirrorDir,
        "rev-parse",
        "refs/heads/thermite/cmp-x/run-local-only",
      ]),
      cPush.commitRef,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("3. /git/runs/:runId.git auth: Bearer + Basic user:tok + Basic tok:, 403 internal/cookies/thm_git_*/receive-pack, 403-before-stat oracle check, thermite_audit, hideRefs, allowAnySHA1InWant=false, and GIT_PROTOCOL allowlist", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p2-git-http-"));
  const reposDir = path.join(dir, "repos");
  const sql = await createTestPgSql();
  await migrateControlDb(sql);

  const server = http.createServer();
  try {
    // Prepare shared bare mirror with commits for run-1, run-2, and run-10 (distinct unreachable commits!)
    await fs.mkdir(reposDir, { recursive: true });
    const { bareDir: sharedBare, workDir: sharedWork } = await createSeededBareRepo(
      reposDir,
      "shared-mirror.git",
    );
    const makeIsolatedBranchCommit = async (file: string, content: string, ref: string) => {
      await runGit(["checkout", "main"], { cwd: sharedWork });
      await runGit(["checkout", "--detach", "HEAD"], { cwd: sharedWork });
      await fs.writeFile(path.join(sharedWork, file), content, "utf8");
      await runGit(["add", file], { cwd: sharedWork });
      await runGit(["commit", "-m", `commit ${ref}`], { cwd: sharedWork });
      const sha = await runGit(["rev-parse", "HEAD"], { cwd: sharedWork });
      await runGit(["push", sharedBare, `${sha}:${ref}`], { cwd: sharedWork });
      return sha;
    };

    const shaRun1 = await makeIsolatedBranchCommit(
      "run1.txt",
      "secret-run1\n",
      "refs/thermite/runs/run-1/attempts/att-1",
    );
    await runGit([
      "--git-dir",
      sharedBare,
      "update-ref",
      "refs/heads/thermite/cmp-1/run-1",
      shaRun1,
    ]);
    const shaRun2 = await makeIsolatedBranchCommit(
      "run2.txt",
      "secret-run2-private\n",
      "refs/thermite/runs/run-2/attempts/att-2",
    );
    await runGit([
      "--git-dir",
      sharedBare,
      "update-ref",
      "refs/heads/thermite/cmp-2/run-2",
      shaRun2,
    ]);
    const shaRun10 = await makeIsolatedBranchCommit(
      "run10.txt",
      "secret-run10-prefix-collision\n",
      "refs/heads/thermite/cmp-1/run-10",
    );

    // Also prepare a dedicated per-run bare repo for run-dedicated (preferring repos/runs/<runId>.git!)
    const wt = createWorktreeManager({
      mirrorsDir: reposDir,
      worktreesDir: path.join(dir, "worktrees"),
    });
    const dedicated = await wt.initManagedRunRepo("run-dedicated", {
      campaignYaml: "name: dedicated-only\n",
      readme: "# Dedicated Per-Run Repo\n",
    });

    // Bootstrap owner session cookie + mint API grant tokens
    await bootstrapOwner(sql, "owner", "very-strong-password-123");
    const login = await loginOwner(sql, "owner", "very-strong-password-123");
    const ownerCookie = login.cookie.split(";")[0] ?? "";

    const ownerTok = await createGrantToken(
      sql,
      { label: "owner-api", principalKind: "operator_token", profile: "owner" },
      "owner",
    );
    const scopedRun1Tok = await createGrantToken(
      sql,
      {
        label: "scoped-run1",
        principalKind: "delegated_agent",
        capabilities: ["runs:read"],
        scope: { runIds: ["run-1"] },
      },
      "owner",
    );
    const scopedCamp1Tok = await createGrantToken(
      sql,
      {
        label: "scoped-cmp1",
        principalKind: "delegated_agent",
        capabilities: ["runs:read"],
        scope: { campaignIds: ["cmp-1"] },
      },
      "owner",
    );
    const kbOnlyTok = await createGrantToken(
      sql,
      {
        label: "kb-only",
        principalKind: "delegated_agent",
        capabilities: ["kb:read"],
        scope: { collectionIds: ["col-1"] },
      },
      "owner",
    );

    const jobTokens = createJobTokenStore();
    const runnerTok = jobTokens.issue({
      jobId: "job-1",
      machineId: "m-1",
      repoId: "shared-mirror",
    });

    const runTable: Record<string, { runId: string; campaignId: string; repoId?: string }> = {
      "run-1": { runId: "run-1", campaignId: "cmp-1", repoId: "shared-mirror" },
      "run-2": { runId: "run-2", campaignId: "cmp-2", repoId: "shared-mirror" },
      "run-10": { runId: "run-10", campaignId: "cmp-1", repoId: "shared-mirror" },
      "run-dedicated": { runId: "run-dedicated", campaignId: "cmp-ded", repoId: "shared-mirror" },
    };

    const handler = createGitHttpHandler({
      reposDir,
      validateToken: jobTokens.validate,
      sql,
      resolveRun: (id) => runTable[id] ?? null,
    });

    server.on("request", (req, res) => {
      void handler(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end("unhandled");
        }
      });
    });
    const port = await listenHttp(server);
    const baseUrl = `http://127.0.0.1:${port}`;

    // Unit assertions on helpers
    assert.equal(sanitizeGitProtocolHeader("version=1"), "version=1");
    assert.equal(sanitizeGitProtocolHeader("version=2"), "version=2");
    assert.equal(sanitizeGitProtocolHeader("version=2:evil=1"), undefined);
    assert.equal(sanitizeGitProtocolHeader("version=0"), undefined);
    assert.equal(sanitizeGitProtocolHeader(undefined), undefined);

    const run1Args = buildRunUploadPackArgs("run-1", "cmp-1");
    assert.ok(run1Args.includes("uploadpack.allowAnySHA1InWant=false"));
    assert.ok(run1Args.includes("uploadpack.allowTipSHA1InWant=false"));
    assert.ok(run1Args.includes("transfer.hideRefs=refs/thermite/runs/"));
    assert.ok(run1Args.includes("transfer.hideRefs=!refs/thermite/runs/run-1/"));
    assert.ok(run1Args.includes("transfer.hideRefs=refs/heads/thermite/"));
    assert.ok(run1Args.includes("transfer.hideRefs=!refs/heads/thermite/cmp-1/run-1"));

    // 1. Unauthenticated -> 401 + WWW-Authenticate Basic realm="Thermite Git"
    const unauth = await fetch(`${baseUrl}/git/runs/run-1.git/info/refs?service=git-upload-pack`);
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get("www-authenticate"), 'Basic realm="Thermite Git"');

    // 2. Internal callers (run_worker / run_advisor) -> 403 even with owner Bearer token!
    for (const role of ["run_worker", "run_advisor"] as const) {
      const res = await fetch(`${baseUrl}/git/runs/run-1.git/info/refs?service=git-upload-pack`, {
        headers: {
          authorization: `Bearer ${ownerTok.token}`,
          "x-thermite-internal-role": role,
        },
      });
      assert.equal(res.status, 403, `Expected 403 for internal role ${role}`);
    }

    // 3. Browser session cookie -> 403 CSRF protection
    const cookieRes = await fetch(
      `${baseUrl}/git/runs/run-1.git/info/refs?service=git-upload-pack`,
      { headers: { cookie: ownerCookie } },
    );
    assert.equal(cookieRes.status, 403);

    // 4. Runner token thm_git_* rejected on /git/runs/:runId.git (403)
    //    AND API token thm_tok_* rejected on /git/:repoId.git (403)!
    const runnerOnRunRoute = await fetch(
      `${baseUrl}/git/runs/run-1.git/info/refs?service=git-upload-pack`,
      { headers: { authorization: `Bearer ${runnerTok}` } },
    );
    assert.equal(runnerOnRunRoute.status, 403);

    const apiOnRunnerRoute = await fetch(
      `${baseUrl}/git/shared-mirror.git/info/refs?service=git-upload-pack`,
      { headers: { authorization: `Bearer ${ownerTok.token}` } },
    );
    assert.equal(apiOnRunnerRoute.status, 403);

    // 5. git-receive-pack unconditionally 403
    const recvGet = await fetch(
      `${baseUrl}/git/runs/run-1.git/info/refs?service=git-receive-pack`,
      {
        headers: { authorization: `Bearer ${ownerTok.token}` },
      },
    );
    assert.equal(recvGet.status, 403);
    const recvPost = await fetch(`${baseUrl}/git/runs/run-1.git/git-receive-pack`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerTok.token}` },
      body: "",
    });
    assert.equal(recvPost.status, 403);

    // 6. Zero 404 vs 403 existence oracle: unknown run-ghost under scoped grants -> 403 BEFORE stat()!
    for (const [label, tok] of [
      ["scoped-run1", scopedRun1Tok.token],
      ["scoped-cmp1", scopedCamp1Tok.token],
      ["kb-only", kbOnlyTok.token],
    ] as const) {
      const ghostRes = await fetch(
        `${baseUrl}/git/runs/run-ghost-nonexistent.git/info/refs?service=git-upload-pack`,
        { headers: { authorization: `Bearer ${tok}` } },
      );
      assert.equal(ghostRes.status, 403, `Expected 403 (not 404) for ${label} on unknown runId`);
    }

    // Scoped run-1 token denied on existing run-2 as well (identical 403!)
    const crossRunRes = await fetch(
      `${baseUrl}/git/runs/run-2.git/info/refs?service=git-upload-pack`,
      { headers: { authorization: `Bearer ${scopedRun1Tok.token}` } },
    );
    assert.equal(crossRunRes.status, 403);

    // Unscoped owner token passes policy & audit, then receives 404 for unknown runId
    const ownerGhostRes = await fetch(
      `${baseUrl}/git/runs/run-ghost-nonexistent.git/info/refs?service=git-upload-pack`,
      { headers: { authorization: `Bearer ${ownerTok.token}` } },
    );
    assert.equal(ownerGhostRes.status, 404);

    // Revoked grant token is rejected (401)
    const tempTok = await createGrantToken(
      sql,
      { label: "revoked-tok", principalKind: "operator_token", capabilities: ["runs:read"] },
      "owner",
    );
    await revokeGrant(sql, tempTok.grant.id);
    const revokedRes = await fetch(
      `${baseUrl}/git/runs/run-1.git/info/refs?service=git-upload-pack`,
      { headers: { authorization: `Bearer ${tempTok.token}` } },
    );
    assert.equal(revokedRes.status, 401);

    // 7. REAL git clone with ALL 3 auth shapes: Bearer, Basic user:tok, and Basic tok:!
    const cloneBearer = path.join(dir, "clone-bearer");
    await runGit(["clone", `${baseUrl}/git/runs/run-1.git`, cloneBearer], {
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `http.${baseUrl}.extraHeader`,
        GIT_CONFIG_VALUE_0: `Authorization: Bearer ${scopedRun1Tok.token}`,
      },
    });
    assert.equal(await fs.readFile(path.join(cloneBearer, "src.txt"), "utf8"), "v1\n");

    const cloneBasicUserTok = path.join(dir, "clone-basic-user-tok");
    await runGit([
      "clone",
      `http://operator:${encodeURIComponent(scopedCamp1Tok.token)}@127.0.0.1:${port}/git/runs/run-1.git`,
      cloneBasicUserTok,
    ]);
    assert.equal(await fs.readFile(path.join(cloneBasicUserTok, "src.txt"), "utf8"), "v1\n");

    const cloneBasicTokColon = path.join(dir, "clone-basic-tok-colon");
    await runGit([
      "clone",
      `http://${encodeURIComponent(scopedRun1Tok.token)}:@127.0.0.1:${port}/git/runs/run-1.git`,
      cloneBasicTokColon,
    ]);
    assert.equal(await fs.readFile(path.join(cloneBasicTokColon, "src.txt"), "utf8"), "v1\n");

    // 8. Prefers per-run repos/runs/<runId>.git even when shared mirror repoId is also set!
    const cloneDedicated = path.join(dir, "clone-dedicated");
    await runGit([
      "clone",
      `http://x-token:${encodeURIComponent(ownerTok.token)}@127.0.0.1:${port}/git/runs/run-dedicated.git`,
      cloneDedicated,
    ]);
    assert.equal(
      await fs.readFile(path.join(cloneDedicated, "README.md"), "utf8"),
      "# Dedicated Per-Run Repo\n",
    );
    assert.equal(
      await runGit(["rev-parse", "HEAD"], { cwd: cloneDedicated }),
      dedicated.baseCommit,
    );

    // 9. hideRefs hides run-2 & run-10 refs while advertising run-1 refs, AND allowAnySHA1InWant=false blocks unadvertised SHA!
    const infoRefsRes = await fetch(
      `${baseUrl}/git/runs/run-1.git/info/refs?service=git-upload-pack`,
      { headers: { authorization: `Bearer ${scopedRun1Tok.token}` } },
    );
    assert.equal(infoRefsRes.status, 200);
    const advertised = await infoRefsRes.text();
    assert.ok(advertised.includes("refs/thermite/runs/run-1/attempts/att-1"));
    assert.ok(advertised.includes("refs/heads/thermite/cmp-1/run-1"));
    assert.equal(advertised.includes("refs/thermite/runs/run-2/"), false);
    assert.equal(advertised.includes("refs/heads/thermite/cmp-2/run-2"), false);
    assert.equal(advertised.includes("refs/heads/thermite/cmp-1/run-10"), false);
    assert.equal(advertised.includes(shaRun2), false);
    assert.equal(advertised.includes(shaRun10), false);

    // Fetching run-1's advertised attempt ref SUCCEEDS
    const fetchRun1Dir = path.join(dir, "fetch-run1");
    await runGit(["init", fetchRun1Dir]);
    await runGit(
      ["fetch", `${baseUrl}/git/runs/run-1.git`, "refs/thermite/runs/run-1/attempts/att-1"],
      {
        cwd: fetchRun1Dir,
        env: {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `http.${baseUrl}.extraHeader`,
          GIT_CONFIG_VALUE_0: `Authorization: Bearer ${scopedRun1Tok.token}`,
        },
      },
    );
    assert.equal(await runGit(["rev-parse", "FETCH_HEAD"], { cwd: fetchRun1Dir }), shaRun1);

    // Fetching hidden run-2 commit by raw 40-char SHA MUST FAIL (allowAnySHA1InWant=false, allowTipSHA1InWant=false)!
    await assert.rejects(() =>
      runGit(["fetch", `${baseUrl}/git/runs/run-1.git`, shaRun2], {
        cwd: fetchRun1Dir,
        env: {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `http.${baseUrl}.extraHeader`,
          GIT_CONFIG_VALUE_0: `Authorization: Bearer ${scopedRun1Tok.token}`,
        },
      }),
    );

    // 10. GIT_PROTOCOL allowlist: version=2 honored on per-run repo, bogus protocol stripped
    const protoV2 = await fetch(
      `${baseUrl}/git/runs/run-dedicated.git/info/refs?service=git-upload-pack`,
      {
        headers: {
          authorization: `Bearer ${ownerTok.token}`,
          "git-protocol": "version=2",
        },
      },
    );
    assert.equal(protoV2.status, 200);
    assert.ok((await protoV2.text()).includes("version 2"));

    const protoInjected = await fetch(
      `${baseUrl}/git/runs/run-dedicated.git/info/refs?service=git-upload-pack`,
      {
        headers: {
          authorization: `Bearer ${ownerTok.token}`,
          "git-protocol": "version=2:injected=evil",
        },
      },
    );
    assert.equal(protoInjected.status, 200);
    assert.equal((await protoInjected.text()).includes("version 2"), false);

    // 11. thermite_audit rows emitted for both allowed clones and denied 403-before-stat attempts!
    const auditRows = await sql<{
      action: string;
      capability: string;
      ok: boolean;
      error_code: string | null;
      scope: { runId?: string };
    }>`
      SELECT action, capability, ok, error_code, scope FROM thermite_audit ORDER BY id ASC
    `;
    assert.ok(auditRows.length >= 6);
    assert.ok(
      auditRows.some(
        (r) =>
          r.action === "git.clone" &&
          r.capability === "runs:read" &&
          r.ok === true &&
          r.scope?.runId === "run-1",
      ),
      "Expected allowed git.clone audit row for run-1",
    );
    assert.ok(
      auditRows.some(
        (r) =>
          r.action === "git.clone" &&
          r.capability === "runs:read" &&
          r.ok === false &&
          r.error_code === "FORBIDDEN" &&
          r.scope?.runId === "run-ghost-nonexistent",
      ),
      "Expected denied FORBIDDEN audit row for unknown runId before stat()",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("4. Bundled git-sync 3-mode syncChampion + git-sync.push_to_remote (local push, HTTPS cred push, SSRF/allowedHosts/host-mismatch/viaWebPairing rejections)", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p2-gitsync-"));
  const sql = await createTestPgSql();
  await migrateControlDb(sql);

  try {
    const secrets = await createSecretsStore(sql, path.join(dir, "secret.key"));
    const credStore = createGitCredentialStore(sql, secrets);
    const wt = createWorktreeManager({
      mirrorsDir: path.join(dir, "repos"),
      worktreesDir: path.join(dir, "worktrees"),
      allowLoopback: true,
    });

    const { bareDir: upstreamBare } = await createSeededBareRepo(dir, "upstream.git");
    const targetLocalBare = path.join(dir, "target-local.git");
    await runGit(["init", "--bare", "--initial-branch=main", targetLocalBare]);
    const targetHttpBare = path.join(dir, "target-http.git");
    await runGit(["init", "--bare", "--initial-branch=main", targetHttpBare]);

    const mirrorRepo = await wt.ensureInternalMirrorRunRepo("run-im", upstreamBare);
    const managedRepo = await wt.initManagedRunRepo("run-mg", {
      campaignYaml: "name: managed-push-test\nmode: research\n",
    });

    // Make a new champion commit in run-im and run-mg
    const tIm = await wt.createTrialWorktree({ repoId: "run-im", trialId: "t-im" });
    await fs.writeFile(path.join(tIm.worktreeDir, "src.txt"), "champion-internal-mirror\n", "utf8");
    const cIm = await commitTrialChanges(tIm.worktreeDir, {
      editablePaths: ["src.txt"],
      message: "mirror champion",
    });
    await tIm.destroy();

    const tMg = await wt.createTrialWorktree({ repoId: "run-mg", trialId: "t-mg" });
    await fs.writeFile(path.join(tMg.worktreeDir, "README.md"), "# Managed Champion\n", "utf8");
    const cMg = await commitTrialChanges(tMg.worktreeDir, {
      editablePaths: ["README.md"],
      message: "managed champion",
    });
    await tMg.destroy();

    // Seed two Git credentials: one for 127.0.0.1 (pushable HTTP server) and one for github.com (for host-mismatch test)
    const httpPushTok = ["pat", "push", "remote", "998877"].join("_");
    const localHttpCred = await credStore.create({
      name: "Local Push PAT",
      kind: "https_pat",
      forge: "generic",
      host: "127.0.0.1",
      username: "x-access-token",
      token: httpPushTok,
    });
    const githubCred = await credStore.create({
      name: "GitHub Only PAT",
      kind: "https_pat",
      forge: "github",
      host: "github.com",
      token: ["pat", "gh", "only", "112233"].join("_"),
    });

    const expectedHttpBasic = `Basic ${Buffer.from(`x-access-token:${httpPushTok}`, "utf8").toString("base64")}`;
    const httpTargetSrv = await startSmartGitServer({
      bareDir: targetHttpBare,
      repoPath: "fork/output.git",
      receivePackStatus: 200,
      expectedBasicAuth: expectedHttpBasic,
    });

    const record = await createControlRecord({ sql });
    const createRun = async (runId: string, gitMode: RunGitMode, commitRef: string) => {
      await record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-p2",
        mode: "hill_climb",
        gitMode,
        config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "push" } },
      });
      await record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: `att-${runId}`,
        commitRef,
        summary: "champion",
      });
      await record.dispatch({
        type: "attempt.judged",
        runId,
        attemptId: `att-${runId}`,
        judgePlugin: "stat",
        judgeVersion: "1.0.0",
        verdict: { outcome: "improve", metricDelta: 1.5, summary: "better" },
      });
      await record.dispatch({
        type: "attempt.promoted",
        runId,
        attemptId: `att-${runId}`,
        commitRef,
        metricDelta: 1.5,
        actor: { principalId: "owner", principalKind: "owner_session" },
      });
    };
    await createRun("run-im", "internal_mirror", cIm.commitRef);
    await createRun("run-mg", "internal_managed", cMg.commitRef);
    // Goal run with only frontierAttemptId (no championAttemptId yet)
    await record.dispatch({
      type: "run.created",
      runId: "run-frontier",
      campaignId: "cmp-p2",
      mode: "goal",
      gitMode: "internal_mirror",
      config: { mode: "goal", live: false, gitPolicy: { onChampion: "push" } },
    });
    await record.dispatch({
      type: "attempt.submitted",
      runId: "run-frontier",
      laneId: "lane-1",
      attemptId: "att-frontier-1",
      commitRef: cIm.commitRef,
      summary: "frontier progress",
    });
    await record.dispatch({
      type: "run.frontier_updated",
      runId: "run-frontier",
      attemptId: "att-frontier-1",
      reason: "manual pin",
      actor: { principalId: "owner", principalKind: "owner_session" },
    });

    const mountGitSync = async (settings: Record<string, string>, allowLoopback = true) => {
      let api: GitSyncProvidedApi | null = null;
      const door = createDoorExecutor({ handlers: {}, installedPluginPrefixes: ["git-sync"] });
      const host = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: async (name, input, grant) =>
          door.execute(name, input, { principalId: "plugin:git-sync", grant, nowMs: Date.now() }),
        registerPluginActions: (p, b) => door.registerPluginActions(p, b),
        unregisterPluginActions: (p) => door.unregisterPluginActions(p),
      });
      await host.load({
        ...createGitSyncPlugin({
          getRun: (id) => record.getState().runs[id],
          getAttempt: (id) => record.getState().attempts[id],
          getBareRepoPath: (run: RunState) =>
            run.runId === "run-mg" ? managedRepo.bareRepoPath : mirrorRepo.bareRepoPath,
          getRemoteUrl: (run: RunState) =>
            run.runId === "run-im" ? "https://github.com/readonly/upstream.git" : null,
          resolveAuth: credStore.resolveAuth,
          allowLoopback,
          resolveHost: async (h) => (h === "127.0.0.1" ? ["127.0.0.1"] : ["203.0.113.50"]),
          dispatchEvent: (ev) => record.dispatch(ev),
          onReady: (provided) => {
            api = provided;
          },
        }),
        secrets: { get: async () => null, set: async () => undefined },
        settings,
      });
      return { door, api: api as unknown as GitSyncProvidedApi };
    };

    const ownerGrant: PolicyGrant = createGrantFromProfile({
      id: "gr-owner",
      label: "owner",
      principalKind: "operator_token",
      profile: "owner",
      grantedBy: "owner",
    });
    const delegateGrant: PolicyGrant = createGrantFromProfile({
      id: "gr-del",
      label: "delegate",
      principalKind: "delegated_agent",
      profile: "autonomous_delegate",
      grantedBy: "owner",
    });
    const authOf = (grant: PolicyGrant, extra?: { viaWebPairing?: boolean }) => ({
      principalId: `token:${grant.id}`,
      grant,
      nowMs: Date.now(),
      ...extra,
    });

    try {
      const { door: defaultDoor, api } = await mountGitSync({});
      const pushAction = defaultDoor.getAction("git-sync.push_to_remote");
      assert.ok(pushAction);
      assert.equal(pushAction.http.method, "POST");
      assert.equal(pushAction.http.path, "/v1/plugins/git-sync/push-to-remote");
      assert.equal(pushAction.capability, "git-sync:write");

      // A. syncChampion on internal_mirror and internal_managed updates local branch cleanly (0 remote push!)
      const syncIm = await api.syncChampion({ runId: "run-im", attemptId: "att-run-im" });
      assert.equal(syncIm.ok, true);
      assert.equal(syncIm.mode, "internal_mirror");
      assert.equal(syncIm.ref, "refs/heads/thermite/cmp-p2/run-im");
      assert.equal(
        await runGit(["--git-dir", mirrorRepo.bareRepoPath, "rev-parse", syncIm.ref ?? ""]),
        cIm.commitRef,
      );

      const syncMg = await api.syncChampion({ runId: "run-mg", attemptId: "att-run-mg" });
      assert.equal(syncMg.ok, true);
      assert.equal(syncMg.mode, "internal_managed");
      assert.equal(syncMg.ref, "refs/heads/thermite/cmp-p2/run-mg");
      assert.equal(
        await runGit(["--git-dir", managedRepo.bareRepoPath, "rev-parse", syncMg.ref ?? ""]),
        cMg.commitRef,
      );

      // B0. REQ-198 (B3): Default settings (allowLocalPush unset / "false") deny local filesystem push targets (403 FORBIDDEN).
      await assert.rejects(
        () =>
          defaultDoor.execute(
            "git-sync.push_to_remote",
            {
              runId: "run-mg",
              targetRemoteUrl: targetLocalBare,
              branch: "published/run-mg-denied",
            },
            authOf(delegateGrant),
          ),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // B. Real push_to_remote to local bare remote when allowLocalPush="true" is explicitly configured (via Door!)
      const { door } = await mountGitSync({ allowLocalPush: "true" });
      const pushLocalRes = (await door.execute(
        "git-sync.push_to_remote",
        {
          runId: "run-mg",
          targetRemoteUrl: targetLocalBare,
          branch: "published/run-mg",
        },
        authOf(delegateGrant),
      )) as { ok: boolean; ref: string; branch: string; commit: string };
      assert.equal(pushLocalRes.ok, true);
      assert.equal(pushLocalRes.ref, "refs/heads/published/run-mg");
      assert.equal(pushLocalRes.branch, "published/run-mg");
      assert.equal(pushLocalRes.commit, cMg.commitRef);
      assert.equal(
        await runGit(["--git-dir", targetLocalBare, "rev-parse", "refs/heads/published/run-mg"]),
        cMg.commitRef,
      );

      // Frontier-only Goal run (no championAttemptId) pushes its frontier commit cleanly
      const pushFrontierRes = (await door.execute(
        "git-sync.push_to_remote",
        {
          runId: "run-frontier",
          targetRemoteUrl: targetLocalBare,
          branch: "published/run-frontier",
        },
        authOf(ownerGrant),
      )) as { ok: boolean; ref: string; commit: string };
      assert.equal(pushFrontierRes.ok, true);
      assert.equal(pushFrontierRes.commit, cIm.commitRef);
      assert.equal(
        await runGit([
          "--git-dir",
          targetLocalBare,
          "rev-parse",
          "refs/heads/published/run-frontier",
        ]),
        cIm.commitRef,
      );

      // C. Real push_to_remote over authenticated HTTP via GitCredentialStore (works with default allowLocalPush="false")
      const pushHttpRes = (await defaultDoor.execute(
        "git-sync.push_to_remote",
        {
          runId: "run-im",
          targetRemoteUrl: httpTargetSrv.repoUrl,
          gitCredentialId: localHttpCred.id,
        },
        authOf(ownerGrant),
      )) as { ok: boolean; ref: string; commit: string };
      assert.equal(pushHttpRes.ok, true);
      assert.equal(pushHttpRes.commit, cIm.commitRef);
      assert.equal(
        await runGit(["--git-dir", targetHttpBare, "rev-parse", pushHttpRes.ref]),
        cIm.commitRef,
      );

      // D. Rejects viaWebPairing (403 FORBIDDEN)
      await assert.rejects(
        () =>
          door.execute(
            "git-sync.push_to_remote",
            { runId: "run-mg", targetRemoteUrl: targetLocalBare },
            authOf(ownerGrant, { viaWebPairing: true }),
          ),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // E. Rejects embedded credentials in targetRemoteUrl (400 VALIDATION_ERROR)
      await assert.rejects(
        () =>
          door.execute(
            "git-sync.push_to_remote",
            { runId: "run-im", targetRemoteUrl: "https://user:secret_tok@github.com/org/repo.git" },
            authOf(ownerGrant),
          ),
        (err: unknown) =>
          isThermiteError(err) &&
          err.code === "VALIDATION_ERROR" &&
          /embedded credentials/i.test(err.message),
      );

      // F. Rejects SSRF blocked metadata IP (400 VALIDATION_ERROR)
      await assert.rejects(
        () =>
          door.execute(
            "git-sync.push_to_remote",
            { runId: "run-im", targetRemoteUrl: `https://${IMDS_IP}/latest/meta.git` },
            authOf(ownerGrant),
          ),
        (err: unknown) =>
          isThermiteError(err) &&
          err.code === "VALIDATION_ERROR" &&
          /Blocked metadata/i.test(err.message),
      );

      // G. Rejects loopback when allowLoopback === false
      const { door: noLoopDoor } = await mountGitSync({}, false);
      await assert.rejects(
        () =>
          noLoopDoor.execute(
            "git-sync.push_to_remote",
            { runId: "run-im", targetRemoteUrl: httpTargetSrv.repoUrl },
            authOf(ownerGrant),
          ),
        (err: unknown) =>
          isThermiteError(err) &&
          err.code === "VALIDATION_ERROR" &&
          /Blocked loopback/i.test(err.message),
      );

      // H. Rejects disallowed host when allowedHosts is configured (403 FORBIDDEN)
      const { door: restrictedDoor } = await mountGitSync({ allowedHosts: "github.com" }, true);
      await assert.rejects(
        () =>
          restrictedDoor.execute(
            "git-sync.push_to_remote",
            { runId: "run-im", targetRemoteUrl: "https://evil.example/org/repo.git" },
            authOf(ownerGrant),
          ),
        (err: unknown) =>
          isThermiteError(err) && err.code === "FORBIDDEN" && /allowedHosts/i.test(err.message),
      );

      // I. Rejects credential host-mismatch (github.com credential targeting gitlab.com)
      await assert.rejects(
        () =>
          door.execute(
            "git-sync.push_to_remote",
            {
              runId: "run-im",
              targetRemoteUrl: "https://gitlab.com/acme/fork.git",
              gitCredentialId: githubCred.id,
            },
            authOf(ownerGrant),
          ),
        (err: unknown) =>
          isThermiteError(err) &&
          err.code === "VALIDATION_ERROR" &&
          /does not match repository host/i.test(err.message),
      );

      // J. Rejects internal run_worker / run_advisor and wrong-run scoped grant (403 FORBIDDEN)
      await assert.rejects(
        () =>
          door.execute(
            "git-sync.push_to_remote",
            { runId: "run-mg", targetRemoteUrl: targetLocalBare },
            {
              principalId: "worker:1",
              callerKind: "run_worker",
              grant: ownerGrant,
              nowMs: Date.now(),
            },
          ),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      const scopedWrongRun: PolicyGrant = {
        id: "gr-wrong",
        label: "wrong-run",
        principalKind: "delegated_agent",
        capabilities: ["git-sync:write"],
        scope: { runIds: ["run-im"] },
        grantedBy: "owner",
      };
      await assert.rejects(
        () =>
          door.execute(
            "git-sync.push_to_remote",
            { runId: "run-mg", targetRemoteUrl: targetLocalBare },
            authOf(scopedWrongRun),
          ),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
    } finally {
      await httpTargetSrv.close();
    }
  } finally {
    await sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
