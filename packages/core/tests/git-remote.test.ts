import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CORE_ACTIONS, getCoreAction } from "../src/api/index.ts";
import {
  type GitCredentialSummary,
  hostsMatchWithAliases,
  isRemoteGitUrl,
  matchGitCredential,
  normalizeGitHost,
  normalizePathPrefix,
  parseGitRemoteUrl,
  validateGitRef,
  validateSafeRepoUrl,
} from "../src/git/index.ts";

function makeCred(
  overrides: Partial<GitCredentialSummary> &
    Pick<GitCredentialSummary, "id" | "name" | "kind" | "host">,
): GitCredentialSummary {
  return {
    forge: "github",
    pathPrefix: null,
    username: null,
    sshPublicKey: null,
    fingerprint: null,
    knownHosts: null,
    apiBase: null,
    hasSecret: true,
    isDefault: false,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("normalizeGitHost & normalizePathPrefix", () => {
  it("normalizes hosts with case folding and IPv6 brackets", () => {
    assert.equal(normalizeGitHost("  GitHub.COM "), "github.com");
    assert.equal(normalizeGitHost("[::1]"), "::1");
    assert.equal(normalizeGitHost("   "), "");
  });

  it("trims slashes and optional .git suffix from path prefixes", () => {
    assert.equal(normalizePathPrefix(undefined), null);
    assert.equal(normalizePathPrefix(null), null);
    assert.equal(normalizePathPrefix(""), null);
    assert.equal(normalizePathPrefix("///"), null);
    assert.equal(normalizePathPrefix("/.git"), null);
    assert.equal(normalizePathPrefix("/my-org/"), "my-org");
    assert.equal(normalizePathPrefix("/my-org/repo.git"), "my-org/repo");
    assert.equal(normalizePathPrefix("my-org/sub//repo.GIT/"), "my-org/sub/repo");
  });
});

describe("parseGitRemoteUrl", () => {
  it("parses HTTPS and HTTP URLs including ports and origins", () => {
    const https = parseGitRemoteUrl("https://GitHub.COM/Org/Repo.git");
    assert.deepEqual(https, {
      transport: "https",
      host: "github.com",
      origin: "https://github.com",
      repoPath: "Org/Repo",
      hasEmbeddedCredentials: false,
      raw: "https://GitHub.COM/Org/Repo.git",
    });

    const httpPort = parseGitRemoteUrl("http://127.0.0.1:8080/team/app/");
    assert.deepEqual(httpPort, {
      transport: "https",
      host: "127.0.0.1",
      port: 8080,
      origin: "http://127.0.0.1:8080",
      repoPath: "team/app",
      hasEmbeddedCredentials: false,
      raw: "http://127.0.0.1:8080/team/app/",
    });

    const customHttpsPort = parseGitRemoteUrl("https://git.example.com:8443/a/b/c.git");
    assert.deepEqual(customHttpsPort, {
      transport: "https",
      host: "git.example.com",
      port: 8443,
      origin: "https://git.example.com:8443",
      repoPath: "a/b/c",
      hasEmbeddedCredentials: false,
      raw: "https://git.example.com:8443/a/b/c.git",
    });
  });

  it("parses ssh:// URLs and SCP-style SSH remotes", () => {
    const sshUrl = parseGitRemoteUrl("ssh://git@ssh.github.com:443/org/repo.git");
    assert.deepEqual(sshUrl, {
      transport: "ssh",
      host: "ssh.github.com",
      port: 443,
      repoPath: "org/repo",
      hasEmbeddedCredentials: false,
      raw: "ssh://git@ssh.github.com:443/org/repo.git",
    });

    const altGitlab = parseGitRemoteUrl("ssh://git@altssh.gitlab.com:443/group/sub/repo.git");
    assert.deepEqual(altGitlab, {
      transport: "ssh",
      host: "altssh.gitlab.com",
      port: 443,
      repoPath: "group/sub/repo",
      hasEmbeddedCredentials: false,
      raw: "ssh://git@altssh.gitlab.com:443/group/sub/repo.git",
    });

    const scp = parseGitRemoteUrl("git@github.com:org/repo.git");
    assert.deepEqual(scp, {
      transport: "ssh",
      host: "github.com",
      repoPath: "org/repo",
      hasEmbeddedCredentials: false,
      raw: "git@github.com:org/repo.git",
    });

    const scpIpv6 = parseGitRemoteUrl("git@[::1]:org/repo.git");
    assert.deepEqual(scpIpv6, {
      transport: "ssh",
      host: "::1",
      repoPath: "org/repo",
      hasEmbeddedCredentials: false,
      raw: "git@[::1]:org/repo.git",
    });
  });

  it("parses local filesystem paths and file:// URLs", () => {
    assert.deepEqual(parseGitRemoteUrl("/srv/repos/demo.git"), {
      transport: "local",
      host: "",
      repoPath: "/srv/repos/demo.git",
      hasEmbeddedCredentials: false,
      raw: "/srv/repos/demo.git",
    });

    assert.deepEqual(parseGitRemoteUrl("."), {
      transport: "local",
      host: "",
      repoPath: ".",
      hasEmbeddedCredentials: false,
      raw: ".",
    });

    assert.deepEqual(parseGitRemoteUrl(".."), {
      transport: "local",
      host: "",
      repoPath: "..",
      hasEmbeddedCredentials: false,
      raw: "..",
    });

    assert.deepEqual(parseGitRemoteUrl("./local-repo"), {
      transport: "local",
      host: "",
      repoPath: "./local-repo",
      hasEmbeddedCredentials: false,
      raw: "./local-repo",
    });

    assert.deepEqual(parseGitRemoteUrl("file:///srv/repos/demo.git"), {
      transport: "local",
      host: "",
      repoPath: "/srv/repos/demo.git",
      hasEmbeddedCredentials: false,
      raw: "file:///srv/repos/demo.git",
    });

    assert.deepEqual(parseGitRemoteUrl("file://LOCALHOST/srv/repos/my%20repo.git"), {
      transport: "local",
      host: "",
      repoPath: "/srv/repos/my repo.git",
      hasEmbeddedCredentials: false,
      raw: "file://LOCALHOST/srv/repos/my%20repo.git",
    });

    // Preserve `..` and `%2e%2e` segments intact for POSIX symlink-aware canonicalization.
    assert.equal(
      parseGitRemoteUrl("file:///allowed/symlink_to_blocked/../secret")?.repoPath,
      "/allowed/symlink_to_blocked/../secret",
    );
    assert.equal(
      parseGitRemoteUrl("file:///allowed/symlink_to_blocked/%2e%2e/secret")?.repoPath,
      "/allowed/symlink_to_blocked/../secret",
    );
  });

  it("rejects file:// URLs with backslashes, unsafe authorities, queries, fragments, or control chars", () => {
    for (const bad of [
      "file:///etc/thermite\\..\\..\\tmp\\safe",
      "file:///etc/thermite%5c..%5c..%5ctmp%5csafe",
      "file:///tmp/safe?query",
      "file:///tmp/safe#frag",
      "file:///tmp/%ZZ",
      "file:///tmp/%c0%af",
      "file:///tmp/null%00byte",
      "file:///tmp/nl%0abyte",
      "file://user@localhost/tmp/safe",
      "file://localhost:80/tmp/safe",
      "file://:80/tmp/safe",
      "file://evil.example/tmp/safe",
      "file://127.0.0.1/tmp/safe",
      "file://localhost",
      "file://",
    ]) {
      assert.equal(parseGitRemoteUrl(bad), null, `expected ${JSON.stringify(bad)} to be rejected`);
    }
  });

  it("flags embedded credentials in HTTP/HTTPS and SSH-with-password URLs", () => {
    const userPass = parseGitRemoteUrl("https://alice:example-token@github.com/org/repo.git");
    assert.equal(userPass?.hasEmbeddedCredentials, true);
    assert.equal(userPass?.origin, "https://github.com");

    const tokenOnly = parseGitRemoteUrl("https://example-token@github.com/org/repo.git");
    assert.equal(tokenOnly?.hasEmbeddedCredentials, true);

    const emptyAt = parseGitRemoteUrl("https://@github.com/org/repo.git");
    assert.equal(emptyAt?.hasEmbeddedCredentials, true);

    const sshPass = parseGitRemoteUrl("ssh://git:secret-pass@github.com/org/repo.git");
    assert.equal(sshPass?.hasEmbeddedCredentials, true);

    const scpPass = parseGitRemoteUrl("git:secret-pass@github.com:org/repo.git");
    assert.equal(scpPass?.hasEmbeddedCredentials, true);
  });

  it("returns null for empty, malformed, flag-like, or unsafe URLs", () => {
    assert.equal(parseGitRemoteUrl(""), null);
    assert.equal(parseGitRemoteUrl("   "), null);
    assert.equal(parseGitRemoteUrl("--upload-pack=evil"), null);
    assert.equal(parseGitRemoteUrl("https://github.com/org/repo\nfoo"), null);
    assert.equal(parseGitRemoteUrl("git://github.com/org/repo.git"), null);
    assert.equal(parseGitRemoteUrl("ext::sh -c id"), null);
    assert.equal(parseGitRemoteUrl("ftp://example.com/repo.git"), null);
    assert.equal(parseGitRemoteUrl("not-a-repo-url"), null);
    assert.equal(parseGitRemoteUrl("https://"), null);
  });
});

describe("validateSafeRepoUrl", () => {
  it("rejects HTTP/HTTPS URLs with embedded credentials with guidance", () => {
    for (const bad of [
      "https://user:example-token@github.com/org/repo.git",
      "https://example-token@github.com/org/repo.git",
      "http://user:pass@127.0.0.1:8080/org/repo.git",
      "ssh://git:pass@github.com/org/repo.git",
    ]) {
      const res = validateSafeRepoUrl(bad);
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.match(res.error, /Setup › Git & Sync/);
      }
    }
  });

  it("accepts clean HTTPS, SSH, SCP, and local repository URLs", () => {
    for (const good of [
      "https://github.com/org/repo.git",
      "http://127.0.0.1:8080/org/repo.git",
      "git@github.com:org/repo.git",
      "ssh://git@github.com/org/repo.git",
      "ssh://git@ssh.github.com:443/org/repo.git",
      "/tmp/demo.git",
      ".",
      "..",
      "./local-repo",
      "../sibling-repo",
      "file:///tmp/demo.git",
    ]) {
      const res = validateSafeRepoUrl(good);
      assert.equal(res.ok, true, `expected ${good} to be accepted`);
    }
  });

  it("rejects empty and unsupported URLs", () => {
    assert.equal(validateSafeRepoUrl("").ok, false);
    assert.equal(validateSafeRepoUrl("ext::sh -c id").ok, false);
    assert.equal(validateSafeRepoUrl("git://github.com/org/repo.git").ok, false);
  });
});

describe("hostsMatchWithAliases", () => {
  it("matches identical hosts case-insensitively", () => {
    assert.equal(hostsMatchWithAliases("github.com", "GitHub.COM"), true);
    assert.equal(hostsMatchWithAliases("git.example.com", "git.example.com", 8443), true);
    assert.equal(hostsMatchWithAliases("github.com", "gitlab.com"), false);
    assert.equal(hostsMatchWithAliases("github.com", "evil-github.com"), false);
  });

  it("supports port-443 SSH aliases for GitHub and GitLab", () => {
    assert.equal(hostsMatchWithAliases("github.com", "ssh.github.com", 443), true);
    assert.equal(hostsMatchWithAliases("github.com", "ssh.github.com", 22), false);
    assert.equal(hostsMatchWithAliases("github.com", "ssh.github.com"), false);
    assert.equal(hostsMatchWithAliases("ssh.github.com", "github.com"), true);
    assert.equal(hostsMatchWithAliases("ssh.github.com", "github.com", 22), true);

    assert.equal(hostsMatchWithAliases("gitlab.com", "altssh.gitlab.com", 443), true);
    assert.equal(hostsMatchWithAliases("gitlab.com", "altssh.gitlab.com", 22), false);
    assert.equal(hostsMatchWithAliases("gitlab.com", "altssh.gitlab.com"), false);
    assert.equal(hostsMatchWithAliases("altssh.gitlab.com", "gitlab.com"), true);
  });
});

describe("matchGitCredential", () => {
  const hostWideOld = makeCred({
    id: "gcr_host_old",
    name: "GitHub Host Old",
    kind: "https_pat",
    host: "github.com",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  const hostWideDefault = makeCred({
    id: "gcr_host_def",
    name: "GitHub Host Default",
    kind: "https_pat",
    host: "github.com",
    isDefault: true,
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  const hostWideNew = makeCred({
    id: "gcr_host_new",
    name: "GitHub Host New",
    kind: "https_pat",
    host: "github.com",
    updatedAt: "2026-12-03T00:00:00.000Z",
  });
  const orgScoped = makeCred({
    id: "gcr_org",
    name: "Org Token",
    kind: "https_pat",
    host: "github.com",
    pathPrefix: "acme",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  const repoScoped = makeCred({
    id: "gcr_repo",
    name: "Repo Token",
    kind: "https_pat",
    host: "github.com",
    pathPrefix: "/acme/secret-repo.git",
    updatedAt: "2026-11-01T00:00:00.000Z",
  });
  const ghSsh = makeCred({
    id: "gcr_gh_ssh",
    name: "GitHub SSH",
    kind: "ssh_key",
    host: "github.com",
  });
  const glSsh = makeCred({
    id: "gcr_gl_ssh",
    name: "GitLab SSH",
    kind: "ssh_key",
    forge: "gitlab",
    host: "gitlab.com",
  });

  it("picks longest pathPrefix, then isDefault, then newest updatedAt", () => {
    const repoRemote = parseGitRemoteUrl("https://github.com/acme/secret-repo.git");
    assert.ok(repoRemote);
    const r1 = matchGitCredential(repoRemote, [
      hostWideDefault,
      orgScoped,
      repoScoped,
      hostWideNew,
    ]);
    assert.equal(r1.matched?.id, "gcr_repo");

    const orgRemote = parseGitRemoteUrl("https://github.com/ACME/other-repo.git");
    assert.ok(orgRemote);
    const r2 = matchGitCredential(orgRemote, [hostWideDefault, orgScoped, repoScoped]);
    assert.equal(r2.matched?.id, "gcr_org");

    // Prefix boundary: "acme" must NOT match "acme-evil/repo"
    const boundaryRemote = parseGitRemoteUrl("https://github.com/acme-evil/repo.git");
    assert.ok(boundaryRemote);
    const r3 = matchGitCredential(boundaryRemote, [orgScoped]);
    assert.equal(r3.matched, null);

    // isDefault beats newer non-default at same prefix length
    const otherRemote = parseGitRemoteUrl("https://github.com/other/repo.git");
    assert.ok(otherRemote);
    const r4 = matchGitCredential(otherRemote, [hostWideOld, hostWideNew, hostWideDefault]);
    assert.equal(r4.matched?.id, "gcr_host_def");

    // newest updatedAt breaks ties when neither is default
    const r5 = matchGitCredential(otherRemote, [hostWideOld, hostWideNew]);
    assert.equal(r5.matched?.id, "gcr_host_new");
  });

  it("matches SSH port-443 aliases and keeps transports isolated", () => {
    const gh443 = parseGitRemoteUrl("ssh://git@ssh.github.com:443/acme/repo.git");
    assert.ok(gh443);
    assert.equal(
      matchGitCredential(gh443, [hostWideDefault, ghSsh, glSsh]).matched?.id,
      "gcr_gh_ssh",
    );

    const gl443 = parseGitRemoteUrl("ssh://git@altssh.gitlab.com:443/group/repo.git");
    assert.ok(gl443);
    assert.equal(
      matchGitCredential(gl443, [hostWideDefault, ghSsh, glSsh]).matched?.id,
      "gcr_gl_ssh",
    );

    const ghBadPort = parseGitRemoteUrl("ssh://git@ssh.github.com:2222/acme/repo.git");
    assert.ok(ghBadPort);
    assert.equal(matchGitCredential(ghBadPort, [ghSsh]).matched, null);

    // HTTPS remote never matches SSH key
    const httpsRemote = parseGitRemoteUrl("https://github.com/acme/repo.git");
    assert.ok(httpsRemote);
    assert.equal(matchGitCredential(httpsRemote, [ghSsh]).matched, null);
  });

  it("validates explicitId strictly on existence, transport, and host (with aliases)", () => {
    const httpsRemote = parseGitRemoteUrl("https://github.com/acme/repo.git");
    const sshRemote = parseGitRemoteUrl("ssh://git@ssh.github.com:443/acme/repo.git");
    const gitlabRemote = parseGitRemoteUrl("https://gitlab.com/group/repo.git");
    const localRemote = parseGitRemoteUrl("/tmp/local.git");
    assert.ok(httpsRemote && sshRemote && gitlabRemote && localRemote);

    const all = [hostWideOld, ghSsh, glSsh];

    // Valid explicit match (including port-443 alias)
    assert.equal(matchGitCredential(httpsRemote, all, "gcr_host_old").matched?.id, "gcr_host_old");
    assert.equal(matchGitCredential(sshRemote, all, "gcr_gh_ssh").matched?.id, "gcr_gh_ssh");

    // Missing ID
    const missing = matchGitCredential(httpsRemote, all, "gcr_missing");
    assert.equal(missing.matched, null);
    assert.match(missing.error ?? "", /not found/i);

    // Transport mismatch: SSH key pinned to HTTPS repo
    const wrongTransport1 = matchGitCredential(httpsRemote, all, "gcr_gh_ssh");
    assert.equal(wrongTransport1.matched, null);
    assert.match(wrongTransport1.error ?? "", /SSH key.*HTTPS/i);

    // Transport mismatch: HTTPS PAT pinned to SSH repo
    const wrongTransport2 = matchGitCredential(sshRemote, all, "gcr_host_old");
    assert.equal(wrongTransport2.matched, null);
    assert.match(wrongTransport2.error ?? "", /HTTPS PAT.*SSH/i);

    // Host mismatch
    const wrongHost = matchGitCredential(gitlabRemote, all, "gcr_host_old");
    assert.equal(wrongHost.matched, null);
    assert.match(wrongHost.error ?? "", /host/i);

    // Local repo: ok without explicitId, error with explicitId
    assert.deepEqual(matchGitCredential(localRemote, all), { matched: null });
    const localPinned = matchGitCredential(localRemote, all, "gcr_host_old");
    assert.equal(localPinned.matched, null);
    assert.match(localPinned.error ?? "", /local/i);
  });
});

describe("Git credential API action contracts", () => {
  it("extends campaigns.dry_run and campaigns.create without exposing git credentials in CORE_ACTIONS", () => {
    const dryRun = getCoreAction("campaigns.dry_run");
    const parsedIn = dryRun.input.parse({
      yaml: "name: test\nmode: hill_climb\n",
      repoUrl: "https://github.com/org/repo.git",
      gitCredentialId: "gcr_abc123",
    });
    assert.equal(parsedIn.repoUrl, "https://github.com/org/repo.git");
    assert.equal(parsedIn.gitCredentialId, "gcr_abc123");

    const parsedOut = dryRun.output.parse({
      valid: true,
      mode: "hill_climb",
      planSummary: "1 lane",
      matchedMachines: [],
      warnings: [],
      gitCheck: {
        ok: true,
        repoUrl: "https://github.com/org/repo.git",
        scheme: "https",
        matchedCredential: {
          id: "gcr_abc123",
          name: "GitHub PAT",
          kind: "https_pat",
          host: "github.com",
          pathPrefix: "org",
        },
        summary: "Authenticated via GitHub PAT",
        warnings: [],
      },
    });
    assert.equal(parsedOut.gitCheck?.matchedCredential?.id, "gcr_abc123");

    const create = getCoreAction("campaigns.create");
    const createIn = create.input.parse({
      name: "demo",
      yaml: "name: demo\nmode: hill_climb\n",
      repoUrl: "git@github.com:org/repo.git",
      gitCredentialId: "gcr_ssh123",
    });
    assert.equal(createIn.gitCredentialId, "gcr_ssh123");

    // Git credential CRUD routes must remain non-MCP, owner-session-only (never in CORE_ACTIONS)
    const gitCredActions = CORE_ACTIONS.filter((a) => a.http.path.includes("/git/credentials"));
    assert.equal(gitCredActions.length, 0);

    const install = getCoreAction("plugins.install");
    const installIn = install.input.parse({
      source: "https://github.com/org/example-plugin",
      ref: "v1.2.0",
      gitCredentialId: "gcr_pat123",
    });
    assert.equal(installIn.source, "https://github.com/org/example-plugin");
    assert.equal(installIn.ref, "v1.2.0");
    assert.equal(installIn.gitCredentialId, "gcr_pat123");
  });
});

describe("isRemoteGitUrl and validateGitRef", () => {
  it("distinguishes remote Git URLs from plugin slugs and local paths", () => {
    for (const remote of [
      "https://github.com/org/plugin",
      "https://github.com/org/plugin.git",
      "http://127.0.0.1:8080/org/plugin.git",
      "git@github.com:org/plugin.git",
      "ssh://git@github.com/org/plugin.git",
    ]) {
      assert.equal(isRemoteGitUrl(remote), true, `expected ${remote} to be a remote Git URL`);
    }
    for (const nonRemote of [
      "net-wireguard",
      "bundled:nats",
      "demo/git-sync",
      "@thermite/plugin-example",
      "/tmp/local-plugin",
      "./local-plugin",
      "file:///tmp/local-plugin",
      "",
    ]) {
      assert.equal(
        isRemoteGitUrl(nonRemote),
        false,
        `expected ${nonRemote} NOT to be a remote Git URL`,
      );
    }
  });

  it("validates safe Git refs and rejects option injection or traversal", () => {
    for (const good of ["main", "v1.2.3", "release/2026-01", "a".repeat(40)]) {
      const res = validateGitRef(good);
      assert.equal(res.ok, true, `expected ref ${good} to be valid`);
    }
    for (const bad of [
      "",
      "   ",
      "--upload-pack=evil",
      "-b",
      "main..other",
      "refs//heads",
      "feature/.hidden",
      "branch.lock",
      "main@{0}",
      "branch with space",
      "main\n",
    ]) {
      assert.equal(validateGitRef(bad).ok, false, `expected ref ${JSON.stringify(bad)} to fail`);
    }
  });
});
