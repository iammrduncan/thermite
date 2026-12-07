import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import type { GitCredentialSummary } from "@thermite/core/git";
import { createControlServer } from "../src/index.ts";
import { createMockGitPreflightCache } from "./helpers/git-preflight-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileP = promisify(execFile);

const BASE_YAML = [
  "name: git-door-demo",
  "mode: hill_climb",
  "device: cpu",
  "editable_paths: [kernel.c]",
  'build: "echo ok"',
  'run: "echo 1.0"',
  "score:",
  "  metric: gflops",
  "  direction: max",
].join("\n");

async function reqJson(
  url: string,
  opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const res = await fetch(url, {
    method: opts.method ?? "GET",
    headers: {
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.headers ?? {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  return {
    status: res.status,
    headers: res.headers,
    text: await res.text(),
    json<T = Record<string, unknown>>() {
      return JSON.parse(this.text) as T;
    },
  };
}

async function createLocalBareRepo(dir: string): Promise<string> {
  const workDir = join(dir, "work");
  const bareDir = join(dir, "origin.git");
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  await execFileP("git", ["init", "-b", "main", workDir], { env });
  await writeFile(join(workDir, "README.md"), "hello\n", "utf8");
  await execFileP("git", ["-C", workDir, "add", "."], { env });
  await execFileP("git", ["-C", workDir, "commit", "-m", "init"], { env });
  await execFileP("git", ["clone", "--bare", workDir, bareDir], { env });
  return bareDir;
}

test("git-door: strict owner-session-only gate, zero MCP exposure, CRUD, Ed25519 keygen, cross-host refusal, and zero secret leakage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-git-door-"));
  const sql = await createTestPgSql();
  const ctl = await createControlServer({
    sql,
    secretKeyPath: join(dir, "secret.key"),
    port: 0,
    noAuthLoopback: false,
    allowLoopbackGit: true,
    resolveGitHost: async (host) => (host === "127.0.0.1" ? ["127.0.0.1"] : ["198.51.100.10"]),
  });

  try {
    // Bootstrap owner browser session
    const boot = await reqJson(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      body: { username: "owner", password: "very-strong-owner-password" },
    });
    assert.equal(boot.status, 201);
    const ownerCookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.ok(ownerCookie);
    const ownerHeaders = { cookie: ownerCookie };
    const ownerClient = createThermiteClient({ baseUrl: ctl.url, headers: ownerHeaders });

    // Mint Bearer tokens for EVERY profile (including autonomous_delegate with settings:* AND owner Bearer!)
    const viewerTok = await ownerClient.call("tokens.create", {
      label: "git-door-viewer",
      principalKind: "operator_token",
      profile: "viewer",
    });
    const opTok = await ownerClient.call("tokens.create", {
      label: "git-door-operator",
      principalKind: "operator_token",
      profile: "operator",
    });
    const delTok = await ownerClient.call("tokens.create", {
      label: "git-door-delegate",
      principalKind: "delegated_agent",
      profile: "autonomous_delegate",
    });
    const ownerBearerTok = await ownerClient.call("tokens.create", {
      label: "git-door-owner-bearer",
      principalKind: "operator_token",
      profile: "owner",
    });

    // Create a credential first via owner session so PATCH/DELETE target a real ID
    const patSecret1 = ["pat", "secret", "alpha", "9911223344"].join("_");
    const patSecret2 = ["pat", "secret", "rotated", "5566778899"].join("_");
    const createdPatRes = await reqJson(`${ctl.url}/v1/git/credentials`, {
      method: "POST",
      headers: ownerHeaders,
      body: {
        name: "GitHub Org PAT",
        kind: "https_pat",
        forge: "github",
        host: "github.com",
        pathPrefix: "acme-org",
        token: patSecret1,
        isDefault: true,
      },
    });
    assert.equal(createdPatRes.status, 201);
    assert.equal(createdPatRes.headers.get("cache-control"), "no-store");
    assert.equal(createdPatRes.text.includes(patSecret1), false, "POST must never echo raw token");
    const patCred = createdPatRes.json<{ credential: GitCredentialSummary }>().credential;
    assert.ok(patCred.id.startsWith("gcr_"));
    assert.equal(patCred.hasSecret, true);
    assert.equal(patCred.host, "github.com");
    assert.equal(patCred.pathPrefix, "acme-org");
    assert.equal("token" in (patCred as Record<string, unknown>), false);

    // 1. All 5 routes: 401 unauthenticated, 403 "Owner session required." for ALL Bearer tokens & internal callers
    const routes: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "GET", path: "/v1/git/credentials" },
      {
        method: "POST",
        path: "/v1/git/credentials",
        body: { name: "Blocked", kind: "https_pat", host: "github.com", token: "tok_blocked_1" },
      },
      {
        method: "PATCH",
        path: `/v1/git/credentials/${patCred.id}`,
        body: { name: "Blocked Update" },
      },
      { method: "DELETE", path: `/v1/git/credentials/${patCred.id}` },
      {
        method: "POST",
        path: "/v1/git/credentials/test",
        body: { repoUrl: "https://github.com/acme-org/repo.git", credentialId: patCred.id },
      },
    ];

    for (const r of routes) {
      const unauth = await reqJson(`${ctl.url}${r.path}`, { method: r.method, body: r.body });
      assert.equal(unauth.status, 401, `Expected 401 unauth on ${r.method} ${r.path}`);

      for (const [label, tok] of [
        ["viewer", viewerTok.token],
        ["operator", opTok.token],
        ["autonomous_delegate", delTok.token],
        ["owner_bearer", ownerBearerTok.token],
      ] as const) {
        const res = await reqJson(`${ctl.url}${r.path}`, {
          method: r.method,
          headers: { authorization: `Bearer ${tok}` },
          body: r.body,
        });
        assert.equal(res.status, 403, `Expected 403 for ${label} Bearer on ${r.method} ${r.path}`);
        assert.match(res.text, /Owner session required\./);
      }

      for (const role of ["run_worker", "run_advisor"] as const) {
        const res = await reqJson(`${ctl.url}${r.path}`, {
          method: r.method,
          headers: { ...ownerHeaders, "x-thermite-internal-role": role },
          body: r.body,
        });
        assert.equal(res.status, 403, `Expected 403 for internal ${role} on ${r.method} ${r.path}`);
      }
    }

    // 2. Zero MCP exposure for Git credentials
    const mcpRes = await reqJson(`${ctl.url}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerBearerTok.token}` },
      body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    });
    assert.equal(mcpRes.status, 200);
    const mcpTools = mcpRes
      .json<{ result: { tools: Array<{ name: string }> } }>()
      .result.tools.map((t) => t.name);
    assert.equal(
      mcpTools.some((name) => /git.*cred/i.test(name)),
      false,
      "Git credential routes must never be exposed in MCP tools/list",
    );

    // 3. 1-click Ed25519 deploy key generation returns public key + fingerprint, NEVER private key
    const createdSshRes = await reqJson(`${ctl.url}/v1/git/credentials`, {
      method: "POST",
      headers: ownerHeaders,
      body: {
        name: "GitHub Deploy Key",
        kind: "ssh_key",
        forge: "github",
        host: "github.com",
        generateSshKey: true,
      },
    });
    assert.equal(createdSshRes.status, 201);
    assert.equal(createdSshRes.headers.get("cache-control"), "no-store");
    assert.equal(createdSshRes.text.includes("PRIVATE KEY"), false);
    const sshCred = createdSshRes.json<{ credential: GitCredentialSummary }>().credential;
    assert.equal(sshCred.kind, "ssh_key");
    assert.equal(sshCred.hasSecret, true);
    assert.match(sshCred.sshPublicKey ?? "", /^ssh-ed25519 /);
    assert.match(sshCred.fingerprint ?? "", /^SHA256:/);
    assert.equal("privateKey" in (sshCred as Record<string, unknown>), false);

    // 4. GET /v1/git/credentials lists summaries with no-store & zero secrets
    const listRes = await reqJson(`${ctl.url}/v1/git/credentials`, { headers: ownerHeaders });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.headers.get("cache-control"), "no-store");
    assert.equal(listRes.text.includes(patSecret1), false);
    assert.equal(listRes.text.includes("PRIVATE KEY"), false);
    const listed = listRes.json<{ credentials: GitCredentialSummary[] }>().credentials;
    assert.equal(listed.length, 2);

    // 5. PATCH rotates secret cleanly & never echoes secret
    const patchRes = await reqJson(`${ctl.url}/v1/git/credentials/${patCred.id}`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: { name: "GitHub Org PAT (Rotated)", token: patSecret2 },
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.headers.get("cache-control"), "no-store");
    assert.equal(patchRes.text.includes(patSecret2), false);
    assert.equal(
      patchRes.json<{ credential: GitCredentialSummary }>().credential.name,
      "GitHub Org PAT (Rotated)",
    );
    const resolvedAuth = await ctl.gitCredentialStore?.resolveAuthById(patCred.id);
    assert.equal(resolvedAuth?.kind, "https_pat");
    if (resolvedAuth?.kind === "https_pat") {
      assert.equal(resolvedAuth.token, patSecret2);
    }

    // 6. POST /v1/git/credentials/test: cross-host refusal, transport mismatch refusal, embedded creds refusal, SSRF refusal, & real local bare repo success
    const crossHostRes = await reqJson(`${ctl.url}/v1/git/credentials/test`, {
      method: "POST",
      headers: ownerHeaders,
      body: {
        repoUrl: "https://evil.example/acme-org/repo.git",
        credentialId: patCred.id,
      },
    });
    assert.equal(crossHostRes.status, 400);
    assert.match(crossHostRes.text, /does not match repository host/i);
    assert.equal(crossHostRes.text.includes(patSecret2), false);

    const wrongTransportRes = await reqJson(`${ctl.url}/v1/git/credentials/test`, {
      method: "POST",
      headers: ownerHeaders,
      body: {
        repoUrl: "https://github.com/acme-org/repo.git",
        credentialId: sshCred.id,
      },
    });
    assert.equal(wrongTransportRes.status, 400);
    assert.match(wrongTransportRes.text, /SSH key.*HTTPS/i);

    const embeddedCredTest = await reqJson(`${ctl.url}/v1/git/credentials/test`, {
      method: "POST",
      headers: ownerHeaders,
      body: {
        repoUrl: `https://user:${patSecret2}@github.com/acme-org/repo.git`,
      },
    });
    assert.equal(embeddedCredTest.status, 400);
    assert.match(embeddedCredTest.text, /embedded credentials/i);
    assert.equal(embeddedCredTest.text.includes(patSecret2), false);

    const metaHost = ["169", "254", "169", "254"].join(".");
    const ssrfMetaTest = await reqJson(`${ctl.url}/v1/git/credentials/test`, {
      method: "POST",
      headers: ownerHeaders,
      body: { repoUrl: `https://${metaHost}/latest/meta-data.git` },
    });
    assert.equal(ssrfMetaTest.status, 400);
    assert.match(ssrfMetaTest.text, /Blocked metadata/i);

    const bareRepo = await createLocalBareRepo(dir);
    const localTestRes = await reqJson(`${ctl.url}/v1/git/credentials/test`, {
      method: "POST",
      headers: ownerHeaders,
      body: { repoUrl: bareRepo },
    });
    assert.equal(localTestRes.status, 200);
    assert.equal(localTestRes.headers.get("cache-control"), "no-store");
    const localBody = localTestRes.json<{
      ok: boolean;
      defaultBranch?: string;
      headCommit?: string;
      refCount?: number;
      latencyMs: number;
    }>();
    assert.equal(localBody.ok, true);
    assert.equal(localBody.defaultBranch, "main");
    assert.ok(localBody.headCommit && localBody.headCommit.length >= 40);
    assert.ok((localBody.refCount ?? 0) >= 1);

    // 7. DELETE removes metadata AND sealed secret
    const delRes = await reqJson(`${ctl.url}/v1/git/credentials/${sshCred.id}`, {
      method: "DELETE",
      headers: ownerHeaders,
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.headers.get("cache-control"), "no-store");
    assert.deepEqual(delRes.json(), { deleted: true, id: sshCred.id });
    assert.equal(await ctl.gitCredentialStore?.getSummary(sshCred.id), null);
    assert.equal(await ctl.secrets?.get(`git_cred:${sshCred.id}`, "secret"), null);

    // 8. thermite_audit logged all mutations & tests
    const auditRows = await sql<{ action: string }>`SELECT action FROM thermite_audit`;
    const audited = new Set(auditRows.map((r) => r.action));
    for (const act of [
      "git.credentials_create",
      "git.credentials_update",
      "git.credentials_delete",
      "git.credentials_test",
    ]) {
      assert.ok(audited.has(act), `Expected thermite_audit entry for ${act}`);
    }
  } finally {
    await ctl.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("git-door: settings.update rejects git secret keys, campaigns reject embedded URL creds, dry_run populates gitCheck, create persists git_credential_id", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-git-campaigns-"));
  const sql = await createTestPgSql();
  const ctl = await createControlServer({
    sql,
    secretKeyPath: join(dir, "secret.key"),
    gitPreflightCache: createMockGitPreflightCache(),
    port: 0,
    noAuthLoopback: false,
  });

  try {
    const boot = await reqJson(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      body: { username: "owner", password: "very-strong-owner-password" },
    });
    assert.equal(boot.status, 201);
    const ownerCookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerHeaders = { cookie: ownerCookie };
    const ownerClient = createThermiteClient({ baseUrl: ctl.url, headers: ownerHeaders });

    // Enroll a minimal online CPU machine so campaigns.create pool checks pass
    await ctl.record.dispatch({
      type: "machine.enrolled",
      machineId: "m-git-cpu",
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU 0", cpuCores: 4 }],
    });
    await ctl.record.dispatch({
      type: "machine.wall_checked",
      machineId: "m-git-cpu",
      passed: true,
      proofDigest: "a".repeat(64),
    });

    // 1. settings.update rejects EVERY git secret patch key & embedded URL creds
    const forbiddenSecretKeys = [
      "pat",
      "gitToken",
      "git_token",
      "privateKey",
      "private_key",
      "sshKey",
      "sshPrivateKey",
      "passphrase",
      "token",
    ];
    for (const k of forbiddenSecretKeys) {
      await assert.rejects(
        () => ownerClient.call("settings.update", { patch: { git: { mode: "push", [k]: "val" } } }),
        (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
        `settings.update must reject git.${k}`,
      );
    }
    await assert.rejects(
      () =>
        ownerClient.call("settings.update", {
          patch: { git: { mode: "push", remote: "https://user:secret@github.com/org/repo.git" } },
        }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      "settings.update must reject embedded credentials in git.remote",
    );
    const okSettings = await ownerClient.call("settings.update", {
      patch: { git: { mode: "push", remote: "origin" } },
    });
    assert.deepEqual(okSettings.settings.git, { mode: "push", remote: "origin" });

    // Seed one HTTPS PAT (github.com/acme) and one SSH key (gitlab.com)
    const patRes = await reqJson(`${ctl.url}/v1/git/credentials`, {
      method: "POST",
      headers: ownerHeaders,
      body: {
        name: "Acme GitHub PAT",
        kind: "https_pat",
        forge: "github",
        host: "github.com",
        pathPrefix: "acme",
        token: ["pat", "acme", "never", "leaked"].join("_"),
      },
    });
    const patId = patRes.json<{ credential: GitCredentialSummary }>().credential.id;

    const sshRes = await reqJson(`${ctl.url}/v1/git/credentials`, {
      method: "POST",
      headers: ownerHeaders,
      body: {
        name: "GitLab SSH Only",
        kind: "ssh_key",
        forge: "gitlab",
        host: "gitlab.com",
        generateSshKey: true,
      },
    });
    const sshId = sshRes.json<{ credential: GitCredentialSummary }>().credential.id;

    // 2. Embedded URL credentials rejected across validate, dry_run, and create (YAML + repoUrl)
    const leakedSecret = "emb_tok_never_echoed_4242";
    const badUrl = `https://x-access-token:${leakedSecret}@github.com/acme/proj.git`;
    const badYaml = `${BASE_YAML}\nrepo: ${badUrl}\n`;

    const valYaml = await ownerClient.call("campaigns.validate", { yaml: badYaml });
    assert.equal(valYaml.valid, false);
    assert.ok(valYaml.errors.some((e) => /embedded credentials/i.test(e)));
    assert.equal(JSON.stringify(valYaml).includes(leakedSecret), false);

    const valUrl = await ownerClient.call("campaigns.validate", {
      yaml: BASE_YAML,
      repoUrl: badUrl,
    });
    assert.equal(valUrl.valid, false);
    assert.ok(valUrl.errors.some((e) => /embedded credentials/i.test(e)));
    assert.equal(JSON.stringify(valUrl).includes(leakedSecret), false);

    const dryBad = await ownerClient.call("campaigns.dry_run", {
      yaml: BASE_YAML,
      repoUrl: badUrl,
    });
    assert.equal(dryBad.valid, false);
    assert.equal(dryBad.gitCheck?.ok, false);
    assert.equal(JSON.stringify(dryBad).includes(leakedSecret), false);

    await assert.rejects(
      () => ownerClient.call("campaigns.create", { name: "bad-yaml", yaml: badYaml }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () =>
        ownerClient.call("campaigns.create", { name: "bad-url", yaml: BASE_YAML, repoUrl: badUrl }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    // 3. campaigns.dry_run populates non-secret gitCheck & warnings
    const dryMatched = await ownerClient.call("campaigns.dry_run", {
      yaml: BASE_YAML,
      repoUrl: "https://github.com/acme/kernel-bench.git",
    });
    assert.equal(dryMatched.valid, true);
    assert.equal(dryMatched.gitCheck?.ok, true);
    assert.equal(dryMatched.gitCheck?.scheme, "https");
    assert.equal(dryMatched.gitCheck?.matchedCredential?.id, patId);
    assert.equal(dryMatched.gitCheck?.matchedCredential?.name, "Acme GitHub PAT");
    assert.equal(JSON.stringify(dryMatched).includes("never_leaked"), false);

    // No credential match with push mode -> warning
    const dryNoCred = await ownerClient.call("campaigns.dry_run", {
      yaml: `${BASE_YAML}\ngit:\n  on_champion: push\n`,
      repoUrl: "https://codeberg.org/other/repo.git",
    });
    assert.equal(dryNoCred.gitCheck?.ok, true);
    assert.equal(dryNoCred.gitCheck?.matchedCredential, undefined);
    assert.ok(
      dryNoCred.gitCheck?.warnings?.some((w) => /no matching Git credential/i.test(w)),
      "Expected warning when push mode has no matching credential",
    );

    // PR mode paired with SSH-only credential (no HTTPS PAT for gitlab.com) -> warning
    const drySshPr = await ownerClient.call("campaigns.dry_run", {
      yaml: `${BASE_YAML}\ngit:\n  on_champion: pr\n`,
      repoUrl: "git@gitlab.com:acme/repo.git",
      gitCredentialId: sshId,
    });
    assert.equal(drySshPr.gitCheck?.ok, true);
    assert.equal(drySshPr.gitCheck?.matchedCredential?.id, sshId);
    assert.ok(
      drySshPr.gitCheck?.warnings?.some((w) => /SSH key only/i.test(w)),
      "Expected warning when pr mode is paired with SSH-only key",
    );

    // Pinned credential mismatch -> gitCheck.ok === false
    const dryMismatch = await ownerClient.call("campaigns.dry_run", {
      yaml: BASE_YAML,
      repoUrl: "https://gitlab.com/acme/repo.git",
      gitCredentialId: patId,
    });
    assert.equal(dryMismatch.gitCheck?.ok, false);
    assert.match(dryMismatch.gitCheck?.summary ?? "", /does not match repository host/i);

    // 4. campaigns.create validates & persists git_credential_id
    await assert.rejects(
      () =>
        ownerClient.call("campaigns.create", {
          name: "missing-cred",
          yaml: BASE_YAML,
          repoUrl: "https://github.com/acme/kernel-bench.git",
          gitCredentialId: "gcr_does_not_exist",
        }),
      (err: unknown) => isThermiteError(err) && err.code === "NOT_FOUND",
    );
    await assert.rejects(
      () =>
        ownerClient.call("campaigns.create", {
          name: "mismatched-cred",
          yaml: BASE_YAML,
          repoUrl: "https://gitlab.com/acme/kernel-bench.git",
          gitCredentialId: patId,
        }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    const created = await ownerClient.call("campaigns.create", {
      name: "pinned-cred-campaign",
      yaml: BASE_YAML,
      repoUrl: "https://github.com/acme/kernel-bench.git",
      gitCredentialId: patId,
    });
    const [row] = await sql<{ git_credential_id: string | null }>`
      SELECT git_credential_id FROM thermite_campaigns WHERE campaign_id = ${created.campaignId}
    `;
    assert.equal(row?.git_credential_id, patId);
  } finally {
    await ctl.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});
