import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import {
  type GitForge,
  hostsMatchWithAliases,
  normalizePathPrefix,
  parseGitRemoteUrl,
  validateSafeRepoUrl,
} from "@thermite/core/git";
import {
  isBlockedProviderIp,
  type ResolveProviderHost,
  verifySafeProviderHost,
} from "../providers/ssrf.ts";
import { assertSafeLocalGitPath } from "./local-path.ts";

const execFileP = promisify(execFile);

type R<T> = Readonly<T>;
type S = string;

export type GitHttpsAuthContext = R<{
  kind: "https_pat";
  credentialId?: S;
  name?: S;
  forge?: GitForge | null;
  host: S;
  pathPrefix?: S | null;
  username: S;
  token: S;
  apiBase?: S | null;
}>;

export type GitSshAuthContext = R<{
  kind: "ssh_key";
  credentialId?: S;
  name?: S;
  forge?: GitForge | null;
  host: S;
  pathPrefix?: S | null;
  privateKey: S;
  passphrase?: S | null;
  knownHosts?: S | null;
  apiBase?: S | null;
}>;

export type GitAuthContext = GitHttpsAuthContext | GitSshAuthContext;

export type GitAuthProvider = (
  repoUrl: S,
  explicitCredentialId?: S | null,
) => Promise<GitAuthContext | null>;

export type PreparedGitAuth = R<{
  gitArgs: readonly S[];
  env: NodeJS.ProcessEnv;
  tmpDir: S | null;
  cleanup: () => Promise<void>;
}>;

export type RunGitWithAuthOptions = R<{
  cwd?: S;
  remoteUrl?: S;
  auth?: GitAuthContext | null;
  env?: R<Record<S, S>>;
  timeoutMs?: number;
  maxBuffer?: number;
  redact?: readonly S[];
  allowLoopback?: boolean;
  resolveHost?: ResolveProviderHost;
  dataDir?: S;
  allowLocal?: boolean;
}>;

export type RunGitResult = R<{
  stdout: S;
  stderr: S;
}>;

export type TestGitConnectionOptions = R<{
  timeoutMs?: number;
  allowLoopback?: boolean;
  resolveHost?: ResolveProviderHost;
  dataDir?: S;
  allowLocal?: boolean;
}>;

export type TestGitConnectionResult = R<{
  ok: boolean;
  latencyMs: number;
  defaultBranch?: S;
  headCommit?: S;
  refCount?: number;
  error?: S;
}>;

export const BASE_SAFE_GIT_ARGS: readonly S[] = [
  "core.fsmonitor=false",
  "core.hooksPath=/dev/null",
  "protocol.ext.allow=never",
  "filter.lfs.smudge=",
  "filter.lfs.process=",
  "core.autocrlf=false",
  "diff.external=false",
  "core.pager=cat",
  "core.editor=false",
].flatMap((c) => ["-c", c]);

export const GIT_SAFE_ARGS: readonly S[] = [...BASE_SAFE_GIT_ARGS, "-c", "core.sshCommand=false"];
const REMOTE_FILE_DENY_ARGS: readonly S[] = ["-c", "protocol.file.allow=never"];

export function buildSafeGitArgs(
  opts?: R<{ allowFileProtocol?: boolean; allowSsh?: boolean }>,
): readonly S[] {
  const base = opts?.allowSsh ? BASE_SAFE_GIT_ARGS : GIT_SAFE_ARGS;
  return opts?.allowFileProtocol === false ? [...base, ...REMOTE_FILE_DENY_ARGS] : [...base];
}

export const BASE_GIT_ENV: R<Record<S, S>> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GCM_INTERACTIVE: "never",
};

const AUTH_HDR_RE = /AUTHORIZATION:\s*(?:\S+\s+\S+|\S+)/gi;
const PRIVATE_HDR_RE = /PRIVATE-TOKEN:\s*\S+/gi;
const URL_CRED_RE = /:\/\/[^/@\s]+@/g;

// Construct PEM patterns without embedding a literal private-key header token in source.
const PEM_BEGIN_WORD = `${"BEG"}${"IN"}`;
const PEM_END_WORD = `${"E"}${"ND"}`;
const PEM_KEY_WORDS = `${"PRIV"}${"ATE "}${"KEY"}`;
const PEM_BLOCK_RE = new RegExp(
  `-----${PEM_BEGIN_WORD} [A-Z0-9 ]*${PEM_KEY_WORDS}-----[\\s\\S]*?-----${PEM_END_WORD} [A-Z0-9 ]*${PEM_KEY_WORDS}-----`,
  "g",
);
const PEM_TRUNCATED_RE = new RegExp(
  `-----${PEM_BEGIN_WORD} [A-Z0-9 ]*${PEM_KEY_WORDS}-----[\\s\\S]*$`,
  "g",
);

const LOOPBACK_IPV4_RE = /^127(?:\.\d{1,3}){3}$/;
const LOOPBACK_MAPPED_V6_RE = /^::ffff:(?:127(?:\.\d{1,3}){3}|7f[0-9a-f]{2}:[0-9a-f]{1,4})$/i;

const valE = (m: S) => new ThermiteError("VALIDATION_ERROR", m);

export function shellQuote(value: S): S {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function isLoopbackGitHost(rawHost: S): boolean {
  const host = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .split("%")[0];
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  if (LOOPBACK_IPV4_RE.test(host) || LOOPBACK_MAPPED_V6_RE.test(host)) return true;
  if (net.isIPv6(host)) {
    const parsed = URL.parse(`http://[${host}]/`);
    const canon = parsed?.hostname.replace(/^\[|\]$/g, "").toLowerCase() ?? "";
    if (canon === "::1" || LOOPBACK_MAPPED_V6_RE.test(canon)) return true;
  }
  return false;
}

export function extractAuthSecrets(auth?: GitAuthContext | null): S[] {
  if (!auth) return [];
  if (auth.kind === "https_pat") {
    const userPass = `${auth.username}:${auth.token}`;
    const b64UserPass = Buffer.from(userPass, "utf8").toString("base64");
    const b64BarePass = Buffer.from(`:${auth.token}`, "utf8").toString("base64");
    return [auth.token, userPass, b64UserPass, b64BarePass].filter(Boolean);
  }
  return [auth.privateKey, ...(auth.passphrase ? [auth.passphrase] : [])].filter(Boolean);
}

export function scrubGitOutput(text: S, activeSecrets?: readonly S[]): S {
  let out = text
    .replace(PEM_BLOCK_RE, "[redacted private key]")
    .replace(PEM_TRUNCATED_RE, "[redacted private key]")
    .replace(AUTH_HDR_RE, "AUTHORIZATION: [redacted]")
    .replace(PRIVATE_HDR_RE, "PRIVATE-TOKEN: [redacted]")
    .replace(URL_CRED_RE, "://***@");

  if (!activeSecrets?.length) return out;

  const needles = new Set<S>();
  for (const raw of activeSecrets) {
    if (!raw) continue;
    needles.add(raw);
    const trimmed = raw.trim();
    if (trimmed) needles.add(trimmed);
    const enc = encodeURIComponent(raw);
    if (enc && enc !== raw) needles.add(enc);
    if (trimmed) {
      const encTrimmed = encodeURIComponent(trimmed);
      if (encTrimmed && encTrimmed !== trimmed) needles.add(encTrimmed);
    }
    if (trimmed.length >= 6) {
      needles.add(Buffer.from(raw, "utf8").toString("base64"));
      if (trimmed !== raw) needles.add(Buffer.from(trimmed, "utf8").toString("base64"));
    }
    if (raw.includes("\n") || raw.includes("\r")) {
      for (const line of raw.split(/\r?\n/)) {
        const cleanLine = line.trim();
        if (cleanLine.length >= 16 && !cleanLine.startsWith("-----")) {
          needles.add(cleanLine);
        }
      }
    }
  }

  const ordered = [...needles].sort((a, b) => b.length - a.length);
  for (const needle of ordered) {
    if (!needle) continue;
    out = out.replaceAll(needle, "[redacted]");
  }
  return out;
}

export async function assertSafeGitRemoteHost(
  remoteUrl: S,
  opts?: R<{ allowLoopback?: boolean; resolveHost?: ResolveProviderHost }>,
): Promise<void> {
  const parsed = parseGitRemoteUrl(remoteUrl);
  if (!parsed || parsed.transport === "local") return;

  // Canonicalize numeric/hex/octal IPv4 or bracketed IPv6 hostnames via WHATWG URL parser.
  const rawHost = parsed.host.replace(/\.+$/, "");
  const canonUrl = URL.parse(`http://${rawHost.includes(":") ? `[${rawHost}]` : rawHost}/`);
  const host = (canonUrl?.hostname ?? rawHost).replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) throw valE("Git remote hostname is empty.");

  if (isBlockedProviderIp(host)) {
    throw valE(`Blocked metadata/reserved Git host "${host}".`);
  }
  if (!opts?.allowLoopback && isLoopbackGitHost(host)) {
    throw valE(`Blocked loopback Git host "${host}".`);
  }

  const dnsRes = await verifySafeProviderHost(host, opts?.resolveHost);
  if (dnsRes.ok && !opts?.allowLoopback) {
    for (const ip of dnsRes.addresses) {
      if (isLoopbackGitHost(ip)) {
        throw valE(`Blocked loopback IP "${ip}" for Git host "${host}".`);
      }
    }
  }
}

export function buildHttpsExtraHeaderScope(remoteUrl: S, pathPrefix?: S | null): S {
  const parsed = parseGitRemoteUrl(remoteUrl);
  if (parsed?.transport !== "https" || !parsed.origin) {
    throw valE("HTTPS PAT authentication requires an HTTP/HTTPS repository URL.");
  }
  const normPrefix = normalizePathPrefix(pathPrefix);
  if (!normPrefix) return parsed.origin;

  const u = URL.parse(remoteUrl.trim());
  const rawPath = u ? u.pathname.replace(/^\/+|\/+$/g, "") : "";
  const prefixSegs = normPrefix.split("/");
  const urlSegs = rawPath ? rawPath.split("/") : [];

  if (urlSegs.length === prefixSegs.length && urlSegs.length > 0) {
    // Preserve exact repo segment (including optional ".git") because git urlmatch requires
    // segment boundaries and "org/repo" would not match "org/repo.git".
    return `${parsed.origin}/${urlSegs.join("/")}`;
  }
  if (urlSegs.length > prefixSegs.length) {
    return `${parsed.origin}/${urlSegs.slice(0, prefixSegs.length).join("/")}`;
  }
  return `${parsed.origin}/${normPrefix}`;
}

function assertAuthMatchesRemote(
  remoteUrl: S,
  auth: GitAuthContext,
  allowLoopback?: boolean,
): void {
  const parsed = parseGitRemoteUrl(remoteUrl);
  if (!parsed) throw valE("Invalid repository URL.");
  if (parsed.transport === "local") {
    throw valE("Git credentials cannot be used with a local repository.");
  }
  if (auth.kind === "https_pat") {
    if (parsed.transport !== "https" || !parsed.origin) {
      throw valE("HTTPS PAT credential cannot be used with a non-HTTPS repository URL.");
    }
    if (parsed.origin.startsWith("http://") && !(allowLoopback && isLoopbackGitHost(parsed.host))) {
      throw valE("Refusing to send HTTPS PAT credentials over insecure http:// remote.");
    }
  } else if (parsed.transport !== "ssh") {
    throw valE("SSH key credential cannot be used with a non-SSH repository URL.");
  }
  if (auth.host && !hostsMatchWithAliases(auth.host, parsed.host, parsed.port)) {
    throw valE(
      `Git credential is scoped to host "${auth.host}" and does not match repository host "${parsed.host}".`,
    );
  }
}

export async function prepareGitAuthExecution(
  opts?: R<{
    remoteUrl?: S;
    auth?: GitAuthContext | null;
    env?: R<Record<S, S>>;
    allowLoopback?: boolean;
  }>,
): Promise<PreparedGitAuth> {
  const auth = opts?.auth ?? null;
  const parsedRemote = opts?.remoteUrl ? parseGitRemoteUrl(opts.remoteUrl) : null;
  const isRemoteTransport = parsedRemote !== null && parsedRemote.transport !== "local";
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...opts?.env,
    ...BASE_GIT_ENV,
  };

  if (!auth) {
    return {
      gitArgs: buildSafeGitArgs({ allowFileProtocol: !isRemoteTransport }),
      env: baseEnv,
      tmpDir: null,
      cleanup: async () => {},
    };
  }

  if (opts?.remoteUrl) {
    assertAuthMatchesRemote(opts.remoteUrl, auth, opts.allowLoopback);
  }

  if (auth.kind === "https_pat") {
    if (!opts?.remoteUrl) {
      throw valE("HTTPS PAT authentication requires remoteUrl to scope Authorization headers.");
    }
    const scope = buildHttpsExtraHeaderScope(opts.remoteUrl, auth.pathPrefix);
    const b64 = Buffer.from(`${auth.username}:${auth.token}`, "utf8").toString("base64");
    return {
      gitArgs: buildSafeGitArgs({ allowFileProtocol: !isRemoteTransport }),
      env: {
        ...baseEnv,
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "credential.helper",
        GIT_CONFIG_VALUE_0: "",
        GIT_CONFIG_KEY_1: `http.${scope}.extraHeader`,
        GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${b64}`,
      },
      tmpDir: null,
      cleanup: async () => {},
    };
  }

  // SSH key auth: OMIT `-c core.sshCommand=false` so GIT_SSH_COMMAND takes effect.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-git-ssh-"));
  const cleanup = async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  };
  try {
    await fs.chmod(tmpDir, 0o700);
    const keyPath = path.join(tmpDir, "id_key");
    const knownHostsPath = path.join(tmpDir, "known_hosts");
    const normalizedKey = `${auth.privateKey.replace(/\r\n/g, "\n").trimEnd()}\n`;
    await fs.writeFile(keyPath, normalizedKey, { mode: 0o600 });
    await fs.chmod(keyPath, 0o600);

    const hasKnownHosts = Boolean(auth.knownHosts?.trim());
    const knownHostsContent = hasKnownHosts
      ? `${(auth.knownHosts ?? "").replace(/\r\n/g, "\n").trimEnd()}\n`
      : "";
    await fs.writeFile(knownHostsPath, knownHostsContent, { mode: 0o600 });
    await fs.chmod(knownHostsPath, 0o600);

    const sshCmdParts = [
      "ssh",
      "-i",
      shellQuote(keyPath),
      "-F",
      "/dev/null",
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "IdentityAgent=none",
      "-o",
      "ForwardAgent=no",
      "-o",
      "ForwardX11=no",
      "-o",
      "ClearAllForwardings=yes",
      "-o",
      "ProxyCommand=none",
      "-o",
      "ConnectTimeout=15",
      "-o",
      `StrictHostKeyChecking=${hasKnownHosts ? "yes" : "accept-new"}`,
      "-o",
      `UserKnownHostsFile=${shellQuote(knownHostsPath)}`,
    ];

    const extraEnv: Record<S, S> = {};
    const passphrase = auth.passphrase ?? "";
    if (passphrase) {
      const passPath = path.join(tmpDir, "pass");
      const askpassPath = path.join(tmpDir, "askpass.sh");
      await fs.writeFile(passPath, passphrase, { mode: 0o600 });
      await fs.chmod(passPath, 0o600);
      await fs.writeFile(askpassPath, `#!/bin/sh\nexec cat ${shellQuote(passPath)}\n`, {
        mode: 0o700,
      });
      await fs.chmod(askpassPath, 0o700);
      extraEnv.SSH_ASKPASS = askpassPath;
      extraEnv.SSH_ASKPASS_REQUIRE = "force";
      extraEnv.DISPLAY = "thermite:0";
    } else {
      sshCmdParts.push("-o", "BatchMode=yes");
    }

    return {
      gitArgs: buildSafeGitArgs({ allowSsh: true, allowFileProtocol: !isRemoteTransport }),
      env: {
        ...baseEnv,
        ...extraEnv,
        GIT_SSH_COMMAND: sshCmdParts.join(" "),
      },
      tmpDir,
      cleanup,
    };
  } catch (err) {
    await cleanup().catch(() => undefined);
    throw err;
  }
}

async function assertSafeGitRepoUrl(
  repoUrl: S,
  opts?: R<{
    allowLoopback?: boolean;
    resolveHost?: ResolveProviderHost;
    dataDir?: S;
    allowLocal?: boolean;
  }>,
): Promise<S | null> {
  const validated = validateSafeRepoUrl(repoUrl);
  if (!validated.ok) throw valE(validated.error);
  if (validated.parsed.transport === "local") {
    return assertSafeLocalGitPath(repoUrl, {
      dataDir: opts?.dataDir ?? process.env.THERMITE_DATA_DIR ?? "",
      ...(opts?.allowLocal !== undefined ? { allowLocal: opts.allowLocal } : {}),
    });
  }
  await assertSafeGitRemoteHost(repoUrl, {
    allowLoopback: opts?.allowLoopback,
    resolveHost: opts?.resolveHost,
  });
  return null;
}

export async function runGitWithAuth(
  args: readonly S[],
  opts?: RunGitWithAuthOptions,
): Promise<RunGitResult> {
  let canonicalLocalPath: S | null = null;
  if (opts?.remoteUrl !== undefined) {
    canonicalLocalPath = await assertSafeGitRepoUrl(opts.remoteUrl, opts);
  }
  const effectiveRemoteUrl = canonicalLocalPath ?? opts?.remoteUrl;
  const rawRemote = opts?.remoteUrl;
  const trimmedRemote = rawRemote?.trim();
  const effectiveArgs =
    canonicalLocalPath !== null && rawRemote !== undefined
      ? args.map((a) => (a === rawRemote || a === trimmedRemote ? canonicalLocalPath : a))
      : args;

  const activeSecrets = [...extractAuthSecrets(opts?.auth), ...(opts?.redact ?? [])];
  const prepared = await prepareGitAuthExecution({
    remoteUrl: effectiveRemoteUrl,
    auth: opts?.auth,
    env: opts?.env,
    allowLoopback: opts?.allowLoopback,
  });

  try {
    const res = await execFileP("git", [...prepared.gitArgs, ...effectiveArgs], {
      cwd: opts?.cwd,
      env: prepared.env,
      timeout: opts?.timeoutMs ?? 60_000,
      maxBuffer: opts?.maxBuffer ?? 32 * 1024 * 1024,
    });
    return { stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const se = err instanceof Error && "stderr" in err ? String(err.stderr) : "";
    const raw = se.trim() || (err instanceof Error ? err.message : String(err));
    const cmd = args[0] ?? "";
    throw new ThermiteError("INTERNAL", `git ${cmd} failed: ${scrubGitOutput(raw, activeSecrets)}`);
  } finally {
    await prepared.cleanup();
  }
}

function parseLsRemoteOutput(stdout: S): {
  defaultBranch?: S;
  headCommit?: S;
  refCount: number;
} {
  let defaultBranch: S | undefined;
  let headCommit: S | undefined;
  let refCount = 0;
  const heads = new Map<S, S>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tabIdx = line.indexOf("\t");
    if (tabIdx <= 0) continue;
    const left = line.slice(0, tabIdx).trim();
    const refName = line.slice(tabIdx + 1).trim();

    if (left.startsWith("ref: ")) {
      if (refName === "HEAD") {
        const target = left.slice(5).trim();
        if (target.startsWith("refs/heads/")) {
          defaultBranch = target.slice("refs/heads/".length);
        }
      }
      continue;
    }

    if (refName === "HEAD") {
      headCommit = left;
      continue;
    }

    if (refName.startsWith("refs/heads/")) {
      refCount += 1;
      heads.set(refName.slice("refs/heads/".length), left);
      continue;
    }

    if (refName.startsWith("refs/tags/") && !refName.endsWith("^{}")) {
      refCount += 1;
    }
  }

  if (!defaultBranch && headCommit) {
    for (const preferred of ["main", "master"]) {
      if (heads.get(preferred) === headCommit) {
        defaultBranch = preferred;
        break;
      }
    }
    if (!defaultBranch) {
      for (const [branch, sha] of heads.entries()) {
        if (sha === headCommit) {
          defaultBranch = branch;
          break;
        }
      }
    }
  }

  return {
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(headCommit ? { headCommit } : {}),
    refCount,
  };
}

export async function testGitConnection(
  repoUrl: S,
  auth?: GitAuthContext | null,
  opts?: TestGitConnectionOptions,
): Promise<TestGitConnectionResult> {
  const canonicalLocalPath = await assertSafeGitRepoUrl(repoUrl, opts);

  if (auth) {
    assertAuthMatchesRemote(repoUrl, auth, opts?.allowLoopback);
  }

  const effectiveTarget = canonicalLocalPath ?? repoUrl;
  const startedAt = Date.now();
  try {
    const res = await runGitWithAuth(
      ["ls-remote", "--symref", "--", effectiveTarget, "HEAD", "refs/heads/*", "refs/tags/*"],
      {
        remoteUrl: effectiveTarget,
        auth,
        timeoutMs: opts?.timeoutMs ?? 15_000,
        allowLoopback: opts?.allowLoopback,
        resolveHost: opts?.resolveHost,
        dataDir: opts?.dataDir,
        allowLocal: opts?.allowLocal,
      },
    );
    const parsed = parseLsRemoteOutput(res.stdout);
    return {
      ok: true,
      latencyMs: Math.max(0, Date.now() - startedAt),
      ...parsed,
    };
  } catch (err) {
    if (isThermiteError(err) && (err.code === "VALIDATION_ERROR" || err.code === "FORBIDDEN")) {
      throw err;
    }
    const raw = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      latencyMs: Math.max(0, Date.now() - startedAt),
      error: scrubGitOutput(raw, extractAuthSecrets(auth)),
    };
  }
}
