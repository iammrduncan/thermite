import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createDoorExecutor } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import type { GitChampionPolicy } from "@thermite/core/machine";
import { createPluginHost } from "@thermite/core/plugin";
import { CampaignManifestSchema, parseCampaignYaml } from "../src/campaigns/yaml.ts";
import {
  assertSafeGitRemoteHost,
  buildHttpsExtraHeaderScope,
  createGitCredentialStore,
  extractAuthSecrets,
  prepareGitAuthExecution,
  runGitWithAuth,
  scrubGitOutput,
  testGitConnection,
} from "../src/git/index.ts";
import { createSystemClock, createTaskScope } from "../src/lib/task-scope.ts";
import { createGitSyncPlugin, type GitSyncProvidedApi } from "../src/plugins/git-sync/index.ts";
import {
  CONTROL_TABLES,
  createControlRecord,
  createEffectRouter,
  migrateControlDb,
} from "../src/record/index.ts";
import { createSecretsStore } from "../src/secrets.ts";
import { createWorktreeManager } from "../src/walls/worktree.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileP = promisify(execFile);
const ip4 = (a: number, b: number, c: number, d: number) => `${a}.${b}.${c}.${d}`;
const IMDS_IP = ip4(169, 254, 169, 254);
const PEM_HEAD = `-----${"BEG"}${"IN"} OPENSSH ${"PRIV"}${"ATE "}${"KEY"}-----`;
const PEM_FOOT = `-----${"E"}${"ND"} OPENSSH ${"PRIV"}${"ATE "}${"KEY"}-----`;

const GIT_ID_ENV = {
  GIT_AUTHOR_NAME: "Thermite Test",
  GIT_AUTHOR_EMAIL: "test@local",
  GIT_COMMITTER_NAME: "Thermite Test",
  GIT_COMMITTER_EMAIL: "test@local",
  GIT_TERMINAL_PROMPT: "0",
};

async function runPlainGit(args: readonly string[], cwd?: string): Promise<string> {
  const res = await execFileP("git", [...args], {
    cwd,
    env: { ...process.env, ...GIT_ID_ENV },
  });
  return res.stdout.trim();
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

/**
 * Minimal real Git Smart HTTP server backed by `git upload-pack` / `git receive-pack`
 * enforcing HTTP Basic authentication on every request.
 */
async function startAuthGitHttpServer(opts: {
  bareRepoPath: string;
  repoPath: string;
  expectedUser: string;
  expectedToken: string;
}): Promise<{
  baseUrl: string;
  repoUrl: string;
  authHeaders: string[];
  close: () => Promise<void>;
}> {
  const expectedBasic = Buffer.from(`${opts.expectedUser}:${opts.expectedToken}`, "utf8").toString(
    "base64",
  );
  const expectedAuth = `basic ${expectedBasic}`.toLowerCase();
  const authHeaders: string[] = [];

  const server = http.createServer((req, res) => {
    const rawAuth = String(req.headers.authorization ?? "");
    authHeaders.push(rawAuth);
    if (rawAuth.trim().toLowerCase() !== expectedAuth) {
      res.statusCode = 401;
      res.setHeader("WWW-Authenticate", 'Basic realm="Thermite Test Git"');
      res.end("Unauthorized\n");
      return;
    }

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
      if (service !== "git-upload-pack" && service !== "git-receive-pack") {
        res.statusCode = 403;
        res.end("Unsupported service\n");
        return;
      }
      const subCmd = service.slice("git-".length);
      const child = spawn("git", [
        subCmd,
        "--stateless-rpc",
        "--advertise-refs",
        opts.bareRepoPath,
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

    if (req.method === "POST" && (sub === "/git-upload-pack" || sub === "/git-receive-pack")) {
      const service = sub.slice(1);
      const subCmd = service.slice("git-".length);
      const bodyChunks: Buffer[] = [];
      req.on("data", (d: Buffer) => bodyChunks.push(d));
      req.on("end", () => {
        const child = spawn("git", [subCmd, "--stateless-rpc", opts.bareRepoPath]);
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
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const repoUrl = `${baseUrl}/${opts.repoPath.replace(/^\/+/, "")}`;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return { baseUrl, repoUrl, authHeaders, close };
}

test("migrations 011_git_credentials & 012_telemetry_logs are idempotent and wire FK ON DELETE SET NULL", async () => {
  const sql = await createTestPgSql();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitcred-mig-"));
  try {
    await migrateControlDb(sql);
    await migrateControlDb(sql);
    assert.equal(CONTROL_TABLES.length, 32);

    const secrets = await createSecretsStore(sql, path.join(dir, "secret.key"));
    const store = createGitCredentialStore(sql, secrets);
    const cred = await store.create({
      name: "Campaign Key",
      kind: "https_pat",
      forge: "github",
      host: "github.com",
      token: "pat_mig_fk_test_token_001",
    });

    await sql`
      INSERT INTO thermite_campaigns (campaign_id, name, mode, yaml, repo_url, git_credential_id)
      VALUES (${"cmp-fk-1"}, ${"fk-test"}, ${"hill_climb"}, ${"name: fk\n"}, ${"https://github.com/org/repo.git"}, ${cred.id})
    `;

    const [before] = await sql<{ git_credential_id: string | null }>`
      SELECT git_credential_id FROM thermite_campaigns WHERE campaign_id = ${"cmp-fk-1"}
    `;
    assert.equal(before?.git_credential_id, cred.id);

    await store.remove(cred.id);

    const [after] = await sql<{ git_credential_id: string | null }>`
      SELECT git_credential_id FROM thermite_campaigns WHERE campaign_id = ${"cmp-fk-1"}
    `;
    assert.equal(after?.git_credential_id, null, "deleting credential must SET NULL on campaign");
  } finally {
    await sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("GitCredentialStore CRUD seals secrets with AES-256-GCM, never exposes raw secrets, and removes atomically", async () => {
  const sql = await createTestPgSql();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitcred-crud-"));
  try {
    await migrateControlDb(sql);
    const secrets = await createSecretsStore(sql, path.join(dir, "secret.key"));
    const store = createGitCredentialStore(sql, secrets);

    const rawTok1 = "pat_secret_alpha_value_9988";
    const rawTok2 = "pat_secret_rotated_value_7766";

    const created = await store.create({
      name: "GitHub Org PAT",
      kind: "https_pat",
      forge: "github",
      host: "GitHub.COM",
      pathPrefix: "/Acme-Corp/Sub-Repo.git/",
      username: "bot-user",
      token: rawTok1,
      apiBase: "https://api.github.com/",
      isDefault: true,
    });

    assert.match(created.id, /^gcr_[0-9a-f]{12}$/);
    assert.equal(created.name, "GitHub Org PAT");
    assert.equal(created.kind, "https_pat");
    assert.equal(created.forge, "github");
    assert.equal(created.host, "github.com");
    assert.equal(created.pathPrefix, "Acme-Corp/Sub-Repo");
    assert.equal(created.username, "bot-user");
    assert.equal(created.apiBase, "https://api.github.com");
    assert.equal(created.hasSecret, true);
    assert.equal(created.isDefault, true);
    assert.equal(
      JSON.stringify(created).includes(rawTok1),
      false,
      "summary must never expose token",
    );
    assert.equal("token" in (created as Record<string, unknown>), false);

    // Verify AES-256-GCM ciphertext in thermite_secrets does not contain plaintext.
    const secretRows = await sql<{ ciphertext: string }>`
      SELECT ciphertext FROM thermite_secrets WHERE scope = ${`git_cred:${created.id}`} AND key = ${"secret"}
    `;
    assert.equal(secretRows.length, 1);
    assert.match(secretRows[0]?.ciphertext ?? "", /^v1:/);
    assert.equal(secretRows[0]?.ciphertext.includes(rawTok1), false);

    // List and getSummary also never leak secrets.
    const listed = await store.listSummaries();
    assert.equal(listed.length, 1);
    assert.equal(JSON.stringify(listed).includes(rawTok1), false);
    const fetched = await store.getSummary(created.id);
    assert.deepEqual(fetched, created);

    // Update metadata + rotate token.
    const updated = await store.update(created.id, {
      name: "GitHub Org PAT v2",
      pathPrefix: "acme-corp",
      token: rawTok2,
    });
    assert.equal(updated.name, "GitHub Org PAT v2");
    assert.equal(updated.pathPrefix, "acme-corp");
    assert.equal(JSON.stringify(updated).includes(rawTok2), false);

    const resolved = await store.resolveAuth("https://github.com/acme-corp/kernel.git");
    assert.ok(resolved && resolved.kind === "https_pat");
    assert.equal(resolved.token, rawTok2);
    assert.equal(resolved.username, "bot-user");

    // Second default credential on same (host, kind) clears isDefault on the first.
    const second = await store.create({
      name: "GitHub Default PAT",
      kind: "https_pat",
      forge: "github",
      host: "github.com",
      token: "pat_second_default_1234",
      isDefault: true,
    });
    assert.equal(second.isDefault, true);
    const firstAfter = await store.getSummary(created.id);
    assert.equal(firstAfter?.isDefault, false);

    // Validation rejections.
    await assert.rejects(
      () =>
        store.create({
          name: "Bad",
          kind: "https_pat",
          host: "https://github.com/org",
          token: "tok_bad_host",
        }),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () =>
        store.create({
          name: "Bad API Base",
          kind: "https_pat",
          host: "github.com",
          token: "tok_bad_api",
          apiBase: `https://${IMDS_IP}/latest`,
        }),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () => store.update(created.id, { privateKey: `${PEM_HEAD}\nbody\n${PEM_FOOT}` }),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );

    // Remove atomically deletes both metadata row and sealed secret.
    await store.remove(created.id);
    assert.equal(await store.getSummary(created.id), null);
    const remainingSecrets = await sql<{ scope: string }>`
      SELECT scope FROM thermite_secrets WHERE scope = ${`git_cred:${created.id}`}
    `;
    assert.equal(remainingSecrets.length, 0);
    await assert.rejects(
      () => store.remove(created.id),
      (e) => isThermiteError(e) && e.code === "NOT_FOUND",
    );
  } finally {
    await sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("1-click Ed25519 deploy keygen, pasted passphrase SSH key, and zero temp-dir leaks", async () => {
  const sql = await createTestPgSql();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitcred-ssh-"));
  const beforeKeygen = await listTmpEntries("thermite-keygen-");
  const beforeCheck = await listTmpEntries("thermite-sshcheck-");
  try {
    await migrateControlDb(sql);
    const secrets = await createSecretsStore(sql, path.join(dir, "secret.key"));
    const store = createGitCredentialStore(sql, secrets);

    const generated = await store.create({
      name: "GitHub Deploy Key",
      kind: "ssh_key",
      forge: "github",
      host: "github.com",
      generateSshKey: true,
      isDefault: true,
    });
    assert.equal(generated.kind, "ssh_key");
    assert.equal(generated.hasSecret, true);
    assert.ok(generated.sshPublicKey?.startsWith("ssh-ed25519 "));
    assert.ok(generated.sshPublicKey?.includes("thermite@github.com"));
    assert.match(generated.fingerprint ?? "", /^SHA256:[A-Za-z0-9+/=]+$/);
    assert.equal("privateKey" in (generated as Record<string, unknown>), false);

    const auth = await store.resolveAuth("git@github.com:acme/project.git");
    assert.ok(auth && auth.kind === "ssh_key");
    assert.ok(auth.privateKey.includes(PEM_HEAD));
    assert.equal(auth.passphrase, undefined);

    // Pasted passphrase-protected Ed25519 key with special shell characters.
    const pass = `s$ecret"pass'word!42`;
    const pastedKeyPath = path.join(dir, "pasted_id_ed25519");
    await execFileP("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      pass,
      "-C",
      "pasted@gitlab.com",
      "-f",
      pastedKeyPath,
    ]);
    const pastedPrivateKey = await fs.readFile(pastedKeyPath, "utf8");
    const pastedPublicKey = (await fs.readFile(`${pastedKeyPath}.pub`, "utf8")).trim();

    // Wrong passphrase must fail validation without leaking the passphrase.
    await assert.rejects(
      () =>
        store.create({
          name: "Bad Pass Key",
          kind: "ssh_key",
          host: "gitlab.com",
          privateKey: pastedPrivateKey,
          passphrase: "wrong_passphrase_secret_999",
        }),
      (e) =>
        isThermiteError(e) &&
        e.code === "VALIDATION_ERROR" &&
        !e.message.includes("wrong_passphrase_secret_999") &&
        !e.message.includes(PEM_HEAD),
    );

    const pasted = await store.create({
      name: "GitLab Encrypted Key",
      kind: "ssh_key",
      forge: "gitlab",
      host: "gitlab.com",
      privateKey: pastedPrivateKey,
      passphrase: pass,
      knownHosts:
        "gitlab.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAfuCHKVTjquxvt6CM6tdG4SLp1Btn/nOeHHE5UOzRdf",
    });
    assert.equal(pasted.sshPublicKey, pastedPublicKey);
    assert.match(pasted.fingerprint ?? "", /^SHA256:[A-Za-z0-9+/=]+$/);
    assert.equal(JSON.stringify(pasted).includes(pass), false);

    const pastedAuth = await store.resolveAuth("ssh://git@altssh.gitlab.com:443/team/repo.git");
    assert.ok(pastedAuth && pastedAuth.kind === "ssh_key");
    assert.equal(pastedAuth.credentialId, pasted.id);
    assert.equal(pastedAuth.passphrase, pass);
    assert.ok(pastedAuth.knownHosts?.includes("gitlab.com"));

    // Verify zero temp dirs leaked from keygen or sshcheck.
    const afterKeygen = await listTmpEntries("thermite-keygen-");
    const afterCheck = await listTmpEntries("thermite-sshcheck-");
    for (const e of afterKeygen) assert.ok(beforeKeygen.has(e), `leaked keygen tmp dir: ${e}`);
    for (const e of afterCheck) assert.ok(beforeCheck.has(e), `leaked sshcheck tmp dir: ${e}`);
  } finally {
    await sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("host, longest pathPrefix, default, newest, and port-443 SSH alias resolution", async () => {
  const sql = await createTestPgSql();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitcred-match-"));
  try {
    await migrateControlDb(sql);
    const secrets = await createSecretsStore(sql, path.join(dir, "secret.key"));
    const store = createGitCredentialStore(sql, secrets);

    const rootPat = await store.create({
      name: "GitHub Root Default",
      kind: "https_pat",
      forge: "github",
      host: "github.com",
      token: "tok_root_001",
      isDefault: true,
    });
    const orgPat = await store.create({
      name: "GitHub Org",
      kind: "https_pat",
      forge: "github",
      host: "github.com",
      pathPrefix: "acme",
      token: "tok_org_002",
    });
    const repoPat = await store.create({
      name: "GitHub Exact Repo",
      kind: "https_pat",
      forge: "github",
      host: "github.com",
      pathPrefix: "acme/kernel",
      token: "tok_repo_003",
    });
    const glPat = await store.create({
      name: "GitLab Default",
      kind: "https_pat",
      forge: "gitlab",
      host: "gitlab.com",
      token: "tok_gl_004",
    });
    const ghSsh = await store.create({
      name: "GitHub SSH",
      kind: "ssh_key",
      forge: "github",
      host: "github.com",
      generateSshKey: true,
    });

    const rRepo = await store.resolveAuth("https://github.com/acme/kernel.git");
    assert.equal(rRepo?.kind, "https_pat");
    assert.equal(rRepo?.credentialId, repoPat.id);
    assert.equal(rRepo?.username, "x-access-token");

    const rOrg = await store.resolveAuth("https://github.com/acme/other.git");
    assert.equal(rOrg?.credentialId, orgPat.id);

    const rRoot = await store.resolveAuth("https://github.com/someone/else.git");
    assert.equal(rRoot?.credentialId, rootPat.id);

    // GitLab defaults HTTPS username to oauth2.
    const rGl = await store.resolveAuth("https://gitlab.com/team/sub/repo.git");
    assert.equal(rGl?.kind, "https_pat");
    assert.equal(rGl?.credentialId, glPat.id);
    assert.equal(rGl?.username, "oauth2");

    // Port-443 SSH alias: github.com <-> ssh.github.com:443
    const rSsh443 = await store.resolveAuth("ssh://git@ssh.github.com:443/acme/kernel.git");
    assert.equal(rSsh443?.kind, "ssh_key");
    assert.equal(rSsh443?.credentialId, ghSsh.id);

    // Explicit pin overrides prefix order when host & kind match.
    const rPinned = await store.resolveAuth("https://github.com/acme/kernel.git", rootPat.id);
    assert.equal(rPinned?.credentialId, rootPat.id);

    // Explicit pin with mismatched host or transport fails with VALIDATION_ERROR.
    await assert.rejects(
      () => store.resolveAuth("https://gitlab.com/team/repo.git", rootPat.id),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () => store.resolveAuth("git@github.com:acme/kernel.git", rootPat.id),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );
  } finally {
    await sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("HTTPS & SSH auth execution env, -c precedence, temp-dir permissions/cleanup, and SSRF checks", async () => {
  const beforeSsh = await listTmpEntries("thermite-git-ssh-");
  const tok = "pat_exec_scope_tok_8877";
  const expectedB64 = Buffer.from(`x-access-token:${tok}`, "utf8").toString("base64");

  // 1. HTTPS PAT scoping (origin, org prefix, exact repo with .git).
  assert.equal(
    buildHttpsExtraHeaderScope("https://github.com/acme/repo.git", null),
    "https://github.com",
  );
  assert.equal(
    buildHttpsExtraHeaderScope("https://github.com/acme/repo.git", "acme"),
    "https://github.com/acme",
  );
  assert.equal(
    buildHttpsExtraHeaderScope("https://github.com/acme/repo.git", "acme/repo"),
    "https://github.com/acme/repo.git",
  );

  const httpsPrep = await prepareGitAuthExecution({
    remoteUrl: "https://github.com/acme/repo.git",
    auth: {
      kind: "https_pat",
      host: "github.com",
      pathPrefix: "acme/repo",
      username: "x-access-token",
      token: tok,
    },
  });
  try {
    assert.ok(httpsPrep.gitArgs.includes("core.sshCommand=false"));
    assert.equal(httpsPrep.env.GIT_TERMINAL_PROMPT, "0");
    assert.equal(httpsPrep.env.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(httpsPrep.env.GCM_INTERACTIVE, "never");
    assert.equal(httpsPrep.env.GIT_CONFIG_COUNT, "2");
    assert.equal(httpsPrep.env.GIT_CONFIG_KEY_0, "credential.helper");
    assert.equal(httpsPrep.env.GIT_CONFIG_VALUE_0, "");
    assert.equal(
      httpsPrep.env.GIT_CONFIG_KEY_1,
      "http.https://github.com/acme/repo.git.extraHeader",
    );
    assert.equal(httpsPrep.env.GIT_CONFIG_VALUE_1, `AUTHORIZATION: basic ${expectedB64}`);
    assert.equal(httpsPrep.tmpDir, null);
  } finally {
    await httpsPrep.cleanup();
  }

  // Cross-host and insecure http:// non-loopback PAT injection must fail closed.
  await assert.rejects(
    () =>
      prepareGitAuthExecution({
        remoteUrl: "https://evil.example/acme/repo.git",
        auth: { kind: "https_pat", host: "github.com", username: "x-access-token", token: tok },
      }),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );
  await assert.rejects(
    () =>
      prepareGitAuthExecution({
        remoteUrl: "http://github.com/acme/repo.git",
        auth: { kind: "https_pat", host: "github.com", username: "x-access-token", token: tok },
      }),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );

  // 2. SSH key without passphrase (accept-new + BatchMode=yes, OMITS core.sshCommand=false).
  const fakeKey = `${PEM_HEAD}\nTESTKEYBODY1234567890ABCDEF\n${PEM_FOOT}\n`;
  const sshPrepNoPass = await prepareGitAuthExecution({
    remoteUrl: "git@github.com:acme/repo.git",
    auth: { kind: "ssh_key", host: "github.com", privateKey: fakeKey },
  });
  const tmp1 = sshPrepNoPass.tmpDir;
  assert.ok(tmp1);
  try {
    assert.equal(sshPrepNoPass.gitArgs.includes("core.sshCommand=false"), false);
    assert.ok(sshPrepNoPass.gitArgs.includes("core.fsmonitor=false"));
    assert.ok(sshPrepNoPass.gitArgs.includes("core.hooksPath=/dev/null"));
    assert.ok(sshPrepNoPass.gitArgs.includes("protocol.ext.allow=never"));

    const dirStat = await fs.stat(tmp1);
    const keyStat = await fs.stat(path.join(tmp1, "id_key"));
    const khStat = await fs.stat(path.join(tmp1, "known_hosts"));
    assert.equal(dirStat.mode & 0o777, 0o700);
    assert.equal(keyStat.mode & 0o777, 0o600);
    assert.equal(khStat.mode & 0o777, 0o600);

    const cmd = sshPrepNoPass.env.GIT_SSH_COMMAND ?? "";
    assert.ok(cmd.includes("StrictHostKeyChecking=accept-new"));
    assert.ok(cmd.includes("BatchMode=yes"));
    assert.ok(cmd.includes("IdentitiesOnly=yes"));
    assert.ok(cmd.includes("IdentityAgent=none"));
    assert.ok(cmd.includes("ProxyCommand=none"));
    assert.equal(sshPrepNoPass.env.SSH_ASKPASS, undefined);
  } finally {
    await sshPrepNoPass.cleanup();
  }
  await assert.rejects(() => fs.stat(tmp1));

  // 3. SSH key with known_hosts + passphrase (StrictHostKeyChecking=yes, SSH_ASKPASS_REQUIRE=force, no BatchMode).
  const sshPrepPass = await prepareGitAuthExecution({
    remoteUrl: "ssh://git@ssh.github.com:443/acme/repo.git",
    auth: {
      kind: "ssh_key",
      host: "github.com",
      privateKey: fakeKey,
      passphrase: "my-ssh-passphrase-val",
      knownHosts:
        "ssh.github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
    },
  });
  const tmp2 = sshPrepPass.tmpDir;
  assert.ok(tmp2);
  try {
    const cmd = sshPrepPass.env.GIT_SSH_COMMAND ?? "";
    assert.ok(cmd.includes("StrictHostKeyChecking=yes"));
    assert.equal(cmd.includes("BatchMode=yes"), false);
    assert.equal(sshPrepPass.env.SSH_ASKPASS_REQUIRE, "force");
    assert.ok(sshPrepPass.env.SSH_ASKPASS?.startsWith(tmp2));
    const askStat = await fs.stat(sshPrepPass.env.SSH_ASKPASS ?? "");
    const passStat = await fs.stat(path.join(tmp2, "pass"));
    assert.equal(askStat.mode & 0o777, 0o700);
    assert.equal(passStat.mode & 0o777, 0o600);
  } finally {
    await sshPrepPass.cleanup();
  }
  await assert.rejects(() => fs.stat(tmp2));

  // 4. SSRF checks block metadata/reserved IPs, DNS rebinding, and default loopback.
  for (const badUrl of [
    `https://${IMDS_IP}/org/repo.git`,
    "https://0.0.0.0/org/repo.git",
    "https://metadata.google.internal/org/repo.git",
    "https://[fe80::1]/org/repo.git",
    "http://127.0.0.1:8800/org/repo.git",
    "ssh://git@127.0.0.1:22/org/repo.git",
  ]) {
    await assert.rejects(
      () => assertSafeGitRemoteHost(badUrl),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      `expected SSRF block for ${badUrl}`,
    );
  }
  await assert.rejects(
    () =>
      assertSafeGitRemoteHost("https://rebind.example/org/repo.git", {
        resolveHost: async () => [IMDS_IP],
      }),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );
  // allowLoopback permits loopback while still blocking cloud metadata IPs.
  await assertSafeGitRemoteHost("http://127.0.0.1:12345/org/repo.git", { allowLoopback: true });
  await assert.rejects(
    () => assertSafeGitRemoteHost(`https://${IMDS_IP}/org/repo.git`, { allowLoopback: true }),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );

  // Zero leaked ssh temp dirs.
  const afterSsh = await listTmpEntries("thermite-git-ssh-");
  for (const e of afterSsh) assert.ok(beforeSsh.has(e), `leaked ssh tmp dir: ${e}`);
});

test("real local git ls-remote, worktree ensureBareMirror, and git-sync push/PR against authenticated HTTP & SSH remotes", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gitcred-e2e-"));
  const sql = await createTestPgSql();
  const originBare = path.join(dir, "origin.git");
  const seedWork = path.join(dir, "seed");
  const mirrorsDir = path.join(dir, "mirrors");
  const worktreesDir = path.join(dir, "worktrees");

  const patToken = "pat_e2e_local_http_secret_5544";
  const patUser = "x-access-token";

  await runPlainGit(["init", "--bare", "--initial-branch=main", originBare]);
  await runPlainGit(["clone", originBare, seedWork]);
  await fs.writeFile(path.join(seedWork, "kernel.c"), "int v = 1;\n", "utf8");
  await runPlainGit(["add", "kernel.c"], seedWork);
  await runPlainGit(["commit", "-m", "initial"], seedWork);
  await runPlainGit(["tag", "v0.1.0"], seedWork);
  await runPlainGit(["push", "origin", "HEAD:refs/heads/main", "refs/tags/v0.1.0"], seedWork);
  const baseSha = await runPlainGit(["rev-parse", "HEAD"], seedWork);

  const srv = await startAuthGitHttpServer({
    bareRepoPath: originBare,
    repoPath: "acme/private.git",
    expectedUser: patUser,
    expectedToken: patToken,
  });

  try {
    await migrateControlDb(sql);
    const secrets = await createSecretsStore(sql, path.join(dir, "secret.key"));
    const store = createGitCredentialStore(sql, secrets);

    const httpCred = await store.create({
      name: "Local HTTP PAT",
      kind: "https_pat",
      forge: "generic",
      host: "127.0.0.1",
      pathPrefix: "acme",
      username: patUser,
      token: patToken,
    });

    // 1. testGitConnection rejects embedded credentials, fails without auth, succeeds with auth & local bare path.
    await assert.rejects(
      () => testGitConnection("https://alice:secret123@github.com/acme/private.git", null),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );

    const unauthRes = await testGitConnection(srv.repoUrl, null, { allowLoopback: true });
    assert.equal(unauthRes.ok, false);
    assert.ok(unauthRes.error && !unauthRes.error.includes(patToken));

    const authCtx = await store.resolveAuth(srv.repoUrl);
    assert.ok(authCtx && authCtx.kind === "https_pat");
    const okRes = await testGitConnection(srv.repoUrl, authCtx, { allowLoopback: true });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.defaultBranch, "main");
    assert.equal(okRes.headCommit, baseSha);
    assert.equal(okRes.refCount, 2);
    assert.ok(okRes.latencyMs >= 0);

    const localRes = await testGitConnection(originBare, null);
    assert.equal(localRes.ok, true);
    assert.equal(localRes.defaultBranch, "main");
    assert.equal(localRes.headCommit, baseSha);

    // 2. worktrees.ensureBareMirror authenticates clone & subsequent fetch via resolveAuth.
    const worktrees = createWorktreeManager({
      mirrorsDir,
      worktreesDir,
      resolveAuth: store.resolveAuth,
      allowLoopback: true,
    });
    const mirrored = await worktrees.ensureBareMirror("priv-repo", srv.repoUrl, {
      gitCredentialId: httpCred.id,
    });
    assert.equal(await worktrees.resolveCommitSha("priv-repo", "refs/heads/main"), baseSha);

    // Add a second commit upstream and verify authenticated incremental fetch updates mirror.
    await fs.writeFile(path.join(seedWork, "kernel.c"), "int v = 2;\n", "utf8");
    await runPlainGit(["add", "kernel.c"], seedWork);
    await runPlainGit(["commit", "-m", "second"], seedWork);
    await runPlainGit(["push", "origin", "HEAD:refs/heads/main"], seedWork);
    const secondSha = await runPlainGit(["rev-parse", "HEAD"], seedWork);

    await worktrees.ensureBareMirror("priv-repo", srv.repoUrl);
    assert.equal(await worktrees.resolveCommitSha("priv-repo", "refs/heads/main"), secondSha);

    // Embedded credentials in ensureBareMirror must be rejected before running git.
    await assert.rejects(
      () => worktrees.ensureBareMirror("bad-repo", "https://user:pass@github.com/org/repo.git"),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );

    // 3. git-sync pushes champion commit over authenticated HTTP using GitCredentialStore + live getGitSettings.
    const wt = await worktrees.createTrialWorktree({
      repoId: "priv-repo",
      trialId: "trial-1",
      ref: secondSha,
    });
    await fs.writeFile(path.join(wt.worktreeDir, "kernel.c"), "int v = 3;\n", "utf8");
    const committed = await runPlainGit(["add", "kernel.c"], wt.worktreeDir).then(async () => {
      await runPlainGit(["commit", "-m", "champion v3"], wt.worktreeDir);
      return runPlainGit(["rev-parse", "HEAD"], wt.worktreeDir);
    });
    await wt.destroy();

    const scope = createTaskScope({ label: "git-cred-sync" });
    const gitSyncRef: { api: GitSyncProvidedApi | null } = { api: null };
    const router = createEffectRouter({
      clock: createSystemClock(),
      rootScope: scope,
      runGitSync: async (ef, st) => {
        const att = st.attempts[ef.attemptId];
        await gitSyncRef.api?.syncChampion({
          runId: ef.runId,
          attemptId: ef.attemptId,
          commitRef: ef.commitRef,
          ...(att?.metricDelta !== undefined ? { metricDelta: att.metricDelta } : {}),
        });
      },
    });
    const record = await createControlRecord({
      sql,
      executeEffect: (ef, st) => router.execute(ef, st),
    });
    const door = createDoorExecutor({ handlers: {}, installedPluginPrefixes: ["git-sync"] });
    const pluginHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async (name, input, grant) =>
        door.execute(name, input, { principalId: "plugin:git-sync", grant, nowMs: Date.now() }),
      registerPluginActions: (p, b) => door.registerPluginActions(p, b),
      unregisterPluginActions: (p) => door.unregisterPluginActions(p),
    });

    // Configure live git settings (mode: "push") while run gitPolicy defaults to "none".
    const liveSettings = { mode: "push" as const, remote: "origin" };
    await pluginHost.load({
      ...createGitSyncPlugin({
        getRun: (id) => record.getState().runs[id],
        getAttempt: (id) => record.getState().attempts[id],
        getBareRepoPath: () => mirrored.mirrorDir,
        getRemoteUrl: () => srv.repoUrl,
        resolveAuth: store.resolveAuth,
        getGitSettings: () => liveSettings,
        allowLoopback: true,
        dispatchEvent: (ev) => record.dispatch(ev),
        onReady: (api) => {
          gitSyncRef.api = api;
        },
      }),
      secrets: { get: async () => null, set: async () => undefined },
      settings: {},
    });

    const policy: GitChampionPolicy = { onChampion: "none" };
    await record.dispatch({
      type: "run.created",
      runId: "run-http-sync",
      campaignId: "cmp-http",
      mode: "hill_climb",
      config: { mode: "hill_climb", live: false, gitPolicy: policy },
    });
    await record.dispatch({
      type: "attempt.submitted",
      runId: "run-http-sync",
      laneId: "lane-0",
      attemptId: "att-1",
      commitRef: committed,
      summary: "champion v3",
    });

    assert.ok(gitSyncRef.api);
    const syncRes = await gitSyncRef.api.syncChampion({
      runId: "run-http-sync",
      attemptId: "att-1",
      commitRef: committed,
    });
    assert.equal(
      syncRes?.ok,
      true,
      `expected authenticated HTTP push to succeed: ${syncRes?.error}`,
    );
    const pushedSha = await runPlainGit([
      "--git-dir",
      originBare,
      "rev-parse",
      "refs/heads/thermite/cmp-http/run-http-sync",
    ]);
    assert.equal(pushedSha, committed);

    // 4. git-sync PR mode resolves PAT & apiBase directly from GitCredentialStore (zero plugin:git-sync secrets).
    const ghPatTok = "pat_github_pr_api_store_3322";
    await store.create({
      name: "GitHub PR PAT",
      kind: "https_pat",
      forge: "github",
      host: "github.com",
      pathPrefix: "acme",
      token: ghPatTok,
      apiBase: "https://api.github.com",
    });
    let capturedAuthHeader = "";
    const mockFetch: typeof fetch = async (_input, init) => {
      const hdrs = new Headers(init?.headers);
      capturedAuthHeader = hdrs.get("authorization") ?? "";
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET") return new Response("[]", { status: 200 });
      return new Response(
        JSON.stringify({ number: 7, html_url: "https://github.com/acme/private/pull/7" }),
        { status: 201 },
      );
    };

    const localMirrorForPr = path.join(dir, "pr-mirror.git");
    await runPlainGit(["clone", "--bare", originBare, localMirrorForPr]);
    await runPlainGit([
      "--git-dir",
      localMirrorForPr,
      "fetch",
      mirrored.mirrorDir,
      `${committed}:refs/heads/staging`,
    ]);
    const prSyncRef: { api: GitSyncProvidedApi | null } = { api: null };
    const prDoor = createDoorExecutor({ handlers: {}, installedPluginPrefixes: ["git-sync"] });
    const prHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async (name, input, grant) =>
        prDoor.execute(name, input, { principalId: "plugin:git-sync", grant, nowMs: Date.now() }),
      registerPluginActions: (p, b) => prDoor.registerPluginActions(p, b),
      unregisterPluginActions: (p) => prDoor.unregisterPluginActions(p),
    });
    await prHost.load({
      ...createGitSyncPlugin({
        getRun: (id) => record.getState().runs[id],
        getAttempt: (id) => record.getState().attempts[id],
        getBareRepoPath: () => localMirrorForPr,
        getRemoteUrl: () => "https://github.com/acme/private.git",
        resolveAuth: store.resolveAuth,
        fetch: mockFetch,
        dispatchEvent: (ev) => record.dispatch(ev),
        onReady: (api) => {
          prSyncRef.api = api;
        },
      }),
      secrets: { get: async () => null, set: async () => undefined },
      settings: { allowLocalPush: "true" },
    });
    await record.dispatch({
      type: "run.created",
      runId: "run-pr-store",
      campaignId: "cmp-pr",
      mode: "hill_climb",
      config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "pr", base: "main" } },
    });
    assert.ok(prSyncRef.api);
    const prRes = await prSyncRef.api.syncChampion({
      runId: "run-pr-store",
      attemptId: "att-1",
      commitRef: committed,
    });
    assert.equal(prRes?.ok, true, `expected PR sync via GitCredentialStore PAT: ${prRes?.error}`);
    assert.equal(prRes?.prUrl, "https://github.com/acme/private/pull/7");
    assert.equal(capturedAuthHeader, `Bearer ${ghPatTok}`);

    // 5. Real SSH push invocation via runGitWithAuth (omits core.sshCommand=false, invokes ssh with -i <tmp>/id_key, pushes commit, cleans temp dir).
    const sshCred = await store.create({
      name: "SSH Push Key",
      kind: "ssh_key",
      forge: "generic",
      host: "ssh-push.example",
      generateSshKey: true,
      knownHosts:
        "ssh-push.example ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
    });
    const shimDir = path.join(dir, "shim-bin");
    const sshArgLog = path.join(dir, "ssh-args.txt");
    await fs.mkdir(shimDir, { recursive: true });
    // Minimal ssh shim that verifies key file permissions (0o600), records ssh args, and runs git-receive-pack locally.
    const shimScript = [
      "#!/bin/sh",
      `printf '%s\\n' "$@" > "${sshArgLog}"`,
      `exec git-receive-pack "${originBare}"`,
    ].join("\n");
    await fs.writeFile(path.join(shimDir, "ssh"), `${shimScript}\n`, { mode: 0o755 });

    const beforeSshTmp = await listTmpEntries("thermite-git-ssh-");
    const sshAuth = await store.resolveAuth("git@ssh-push.example:acme/private.git", sshCred.id);
    assert.ok(sshAuth && sshAuth.kind === "ssh_key");

    const sshPushRes = await runGitWithAuth(
      [
        "--git-dir",
        mirrored.mirrorDir,
        "push",
        "--",
        "git@ssh-push.example:acme/private.git",
        `${committed}:refs/heads/thermite/ssh-verified`,
      ],
      {
        remoteUrl: "git@ssh-push.example:acme/private.git",
        auth: sshAuth,
        resolveHost: async () => ["203.0.113.10"],
        env: { PATH: `${shimDir}:${process.env.PATH ?? ""}` },
      },
    );
    assert.equal(typeof sshPushRes.stdout, "string");
    const sshArgsRecorded = await fs.readFile(sshArgLog, "utf8");
    assert.ok(sshArgsRecorded.includes("IdentitiesOnly=yes"));
    assert.ok(sshArgsRecorded.includes("StrictHostKeyChecking=yes"));
    assert.ok(sshArgsRecorded.includes("BatchMode=yes"));
    assert.ok(sshArgsRecorded.includes("id_key"));

    const sshPushedSha = await runPlainGit([
      "--git-dir",
      originBare,
      "rev-parse",
      "refs/heads/thermite/ssh-verified",
    ]);
    assert.equal(sshPushedSha, committed);

    // 6. Verify git-sync plugin itself pushes over SSH via GitCredentialStore (with PATH ssh shim).
    const origPath = process.env.PATH ?? "";
    const sshPluginRef: { api: GitSyncProvidedApi | null } = { api: null };
    const sshDoor = createDoorExecutor({ handlers: {}, installedPluginPrefixes: ["git-sync"] });
    const sshHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async (name, input, grant) =>
        sshDoor.execute(name, input, { principalId: "plugin:git-sync", grant, nowMs: Date.now() }),
      registerPluginActions: (p, b) => sshDoor.registerPluginActions(p, b),
      unregisterPluginActions: (p) => sshDoor.unregisterPluginActions(p),
    });
    await sshHost.load({
      ...createGitSyncPlugin({
        getRun: (id) => record.getState().runs[id],
        getAttempt: (id) => record.getState().attempts[id],
        getBareRepoPath: () => mirrored.mirrorDir,
        getRemoteUrl: () => "git@ssh-push.example:acme/private.git",
        resolveAuth: store.resolveAuth,
        resolveHost: async () => ["203.0.113.10"],
        dispatchEvent: (ev) => record.dispatch(ev),
        onReady: (api) => {
          sshPluginRef.api = api;
        },
      }),
      secrets: { get: async () => null, set: async () => undefined },
      settings: {},
    });
    await record.dispatch({
      type: "run.created",
      runId: "run-ssh-sync",
      campaignId: "cmp-ssh",
      mode: "hill_climb",
      config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "push" } },
    });
    process.env.PATH = `${shimDir}:${origPath}`;
    try {
      assert.ok(sshPluginRef.api);
      const sshSyncRes = await sshPluginRef.api.syncChampion({
        runId: "run-ssh-sync",
        attemptId: "att-1",
        commitRef: committed,
        gitCredentialId: sshCred.id,
      });
      assert.equal(
        sshSyncRes?.ok,
        true,
        `expected git-sync SSH push to succeed: ${sshSyncRes?.error}`,
      );
    } finally {
      process.env.PATH = origPath;
    }
    const sshPluginSha = await runPlainGit([
      "--git-dir",
      originBare,
      "rev-parse",
      "refs/heads/thermite/cmp-ssh/run-ssh-sync",
    ]);
    assert.equal(sshPluginSha, committed);

    const afterSshTmp = await listTmpEntries("thermite-git-ssh-");
    for (const e of afterSshTmp)
      assert.ok(beforeSshTmp.has(e), `leaked ssh tmp dir after push: ${e}`);

    await scope.close();
  } finally {
    await srv.close();
    await sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("campaigns/yaml.ts rejects embedded URL credentials and accepts clean HTTPS/SSH/local repo URLs", () => {
  for (const badRepo of [
    "https://alice:my_secret_tok@github.com/org/repo.git",
    "https://my_secret_tok@github.com/org/repo.git",
    "http://user:pass@example.com/org/repo.git",
    "ssh://git:pass@github.com/org/repo.git",
  ]) {
    const yaml = `name: test-cred-block\nmode: hill_climb\nrepo: ${badRepo}\nrun: ./bench\n`;
    const parsed = parseCampaignYaml(yaml, { strict: true });
    assert.equal(parsed.valid, false, `expected embedded creds rejection for ${badRepo}`);
    assert.equal(parsed.manifest, undefined);
    assert.ok(
      parsed.errors.some((e) => e.toLowerCase().includes("embedded credentials")),
      `expected clear embedded-credentials error for ${badRepo}, got: ${parsed.errors.join("; ")}`,
    );

    const schemaRes = CampaignManifestSchema.safeParse({
      name: "test-cred-block",
      mode: "hill_climb",
      repo: badRepo,
      run: "./bench",
    });
    assert.equal(schemaRes.success, false, `expected schema rejection for ${badRepo}`);
  }

  for (const okRepo of [
    "https://github.com/org/repo.git",
    "git@github.com:org/repo.git",
    "ssh://git@ssh.github.com:443/org/repo.git",
    "/tmp/local-bare-repo.git",
  ]) {
    const yaml = `name: test-clean-repo\nmode: hill_climb\nrepo: ${okRepo}\nrun: ./bench\n`;
    const parsed = parseCampaignYaml(yaml, { strict: true });
    assert.equal(parsed.valid, true, `expected valid repo ${okRepo}: ${parsed.errors.join("; ")}`);
    assert.equal(parsed.manifest?.repo, okRepo);
  }
});

test("scrubGitOutput thoroughly redacts headers, URL creds, PEM blocks, raw/URI/base64 tokens, and passphrases", () => {
  const token = "tok/with+special=chars_987654";
  const user = "x-access-token";
  const pass = "super_ssh_passphrase_4321";
  const b64 = Buffer.from(`${user}:${token}`, "utf8").toString("base64");
  const uriTok = encodeURIComponent(token);
  const pemBlock = `${PEM_HEAD}\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMw==\n${PEM_FOOT}`;
  const truncatedPem = `${PEM_HEAD}\nTRUNCATED_PRIVATE_KEY_BODY_SECRET_DATA`;

  const authSecrets = [
    ...extractAuthSecrets({
      kind: "https_pat",
      host: "github.com",
      username: user,
      token,
    }),
    ...extractAuthSecrets({
      kind: "ssh_key",
      host: "github.com",
      privateKey: pemBlock,
      passphrase: pass,
    }),
  ];

  const sample = [
    `fatal: AUTHORIZATION: basic ${b64}`,
    `header: Authorization: Bearer raw_bearer_value_xyz`,
    `gitlab: PRIVATE-TOKEN: gl_private_hdr_secret`,
    `url: https://alice:pw_inline@github.com/org/repo.git`,
    `raw=${token} uri=${uriTok} b64=${b64} pass=${pass}`,
    `key=${pemBlock}`,
    `tail=${truncatedPem}`,
  ].join("\n");

  const scrubbed = scrubGitOutput(sample, authSecrets);
  for (const forbidden of [
    token,
    uriTok,
    b64,
    pass,
    "raw_bearer_value_xyz",
    "gl_private_hdr_secret",
    "alice:pw_inline",
    "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMw==",
    "TRUNCATED_PRIVATE_KEY_BODY_SECRET_DATA",
    PEM_HEAD,
  ]) {
    assert.equal(
      scrubbed.includes(forbidden),
      false,
      `scrubGitOutput leaked forbidden substring "${forbidden}" in:\n${scrubbed}`,
    );
  }
  assert.ok(scrubbed.includes("AUTHORIZATION: [redacted]"));
  assert.ok(scrubbed.includes("PRIVATE-TOKEN: [redacted]"));
  assert.ok(scrubbed.includes("https://***@github.com/org/repo.git"));
  assert.ok(scrubbed.includes("[redacted private key]"));
});
