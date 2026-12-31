import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import { hostsMatchWithAliases, parseGitRemoteUrl, validateSafeRepoUrl } from "@thermite/core/git";
import type { GitPreflightResult } from "@thermite/core/machine";
import type { ResolveProviderHost } from "../providers/ssrf.ts";
import {
  assertSafeGitRemoteHost,
  extractAuthSecrets,
  type GitAuthContext,
  type GitHttpsAuthContext,
  type GitSshAuthContext,
  isLoopbackGitHost,
  runGitWithAuth,
  scrubGitOutput,
  shellQuote,
} from "./exec.ts";
import { assertSafeLocalGitPath } from "./local-path.ts";

type R<T> = Readonly<T>;
type S = string;

export const DEFAULT_GIT_PREFLIGHT_TIMEOUT_MS = 10_000;
export const DEFAULT_GIT_PREFLIGHT_CACHE_TTL_MS = 30_000;
const MAX_REDIRECTS = 5;
const MAX_SSH_PROBE_BYTES = 64 * 1024;
const PKT_LINE_PREFIX_RE = /^[0-9a-f]{4}/i;
const PKT_LINE_HEX_RE = /^[0-9a-f]{4}$/i;
const KNOWN_HOSTS_ADDED_WARN_RE =
  /^Warning:\s+Permanently added\b.*to the list of known hosts\.?\s*$/i;
const SCP_REMOTE_RE = /^([^/@\s]+)@(\[[^\]]+\]|[^/:\s]+):(.+)$/;

type ReceivePackPktScan = R<{
  sawFlush: boolean;
  refLines: number;
  errMessage?: S;
  invalid: boolean;
}>;

function parseReceivePackPktLines(buf: Buffer): ReceivePackPktScan {
  let offset = 0;
  let refLines = 0;
  while (offset + 4 <= buf.length) {
    const hex = buf.subarray(offset, offset + 4).toString("ascii");
    if (!PKT_LINE_HEX_RE.test(hex)) {
      return { sawFlush: false, refLines, invalid: true };
    }
    const len = Number.parseInt(hex, 16);
    if (len === 0) {
      return { sawFlush: true, refLines, invalid: false };
    }
    if (len < 4) {
      return { sawFlush: false, refLines, invalid: true };
    }
    if (offset + len > buf.length) {
      // Incomplete pkt-line frame; wait for remaining bytes.
      return { sawFlush: false, refLines, invalid: false };
    }
    const payload = buf.subarray(offset + 4, offset + len).toString("utf8");
    if (payload.startsWith("ERR ")) {
      return {
        sawFlush: false,
        refLines,
        errMessage: payload.slice(4).trim() || "Remote git-receive-pack returned protocol error.",
        invalid: false,
      };
    }
    refLines += 1;
    offset += len;
  }
  return { sawFlush: false, refLines, invalid: false };
}

function stripBenignSshWarnings(raw: S): S {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !KNOWN_HOSTS_ADDED_WARN_RE.test(line))
    .join(" ");
}

export type ProbeRemoteAccessOptions = R<{
  timeoutMs?: number;
  allowLoopback?: boolean;
  resolveHost?: ResolveProviderHost;
  requireRemotePush?: boolean;
  fetch?: typeof fetch;
  env?: R<Record<S, S>>;
  sshBin?: S;
  now?: () => number;
  dataDir?: S;
  allowLocal?: boolean;
}>;

export type RemoteAccessProbeResult = GitPreflightResult &
  R<{
    error?: S;
    blockedByRequireRemotePush?: boolean;
    defaultBranch?: S;
    headCommit?: S;
  }>;

export type GitPreflightCacheOptions = R<{
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}>;

export type GitPreflightCacheProbeOptions = ProbeRemoteAccessOptions &
  R<{
    credentialId?: S | null;
    bypassCache?: boolean;
  }>;

export type GitPreflightCache = R<{
  probe(
    repoUrl: S | undefined | null,
    auth: GitAuthContext | null,
    opts?: GitPreflightCacheProbeOptions,
  ): Promise<RemoteAccessProbeResult>;
  get(
    repoUrl: S | undefined | null,
    credentialId?: S | null,
    requireRemotePush?: boolean,
  ): RemoteAccessProbeResult | undefined;
  invalidate(repoUrl?: S | null, credentialId?: S | null): void;
  clear(): void;
  readonly size: number;
}>;

const valE = (m: S) => new ThermiteError("VALIDATION_ERROR", m);

function applyRequireRemotePush(
  base: RemoteAccessProbeResult,
  requireRemotePush?: boolean,
): RemoteAccessProbeResult {
  if (!requireRemotePush || base.pushable) return base;
  const blockerMsg =
    base.error ??
    (base.resolvedGitMode === "internal_managed"
      ? "Remote push is required, but no repository URL was configured."
      : "Remote push is required, but the upstream repository rejected push access.");
  const warnings = base.warnings?.includes(blockerMsg)
    ? [...base.warnings]
    : [...(base.warnings ?? []), blockerMsg];
  return {
    ...base,
    warnings,
    detail: base.detail ?? blockerMsg,
    error: blockerMsg,
    blockedByRequireRemotePush: true,
  };
}

function parseLsRemoteSummary(stdout: S): { defaultBranch?: S; headCommit?: S } {
  let defaultBranch: S | undefined;
  let headCommit: S | undefined;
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
      heads.set(refName.slice("refs/heads/".length), left);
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
  if (!defaultBranch) {
    if (heads.has("main")) defaultBranch = "main";
    else if (heads.has("master")) defaultBranch = "master";
    else defaultBranch = heads.keys().next().value;
  }
  if (!headCommit && defaultBranch) {
    headCommit = heads.get(defaultBranch);
  }

  return {
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(headCommit ? { headCommit } : {}),
  };
}

function assertProbeAuthMatches(repoUrl: S, auth: GitAuthContext, allowLoopback?: boolean): void {
  const parsed = parseGitRemoteUrl(repoUrl);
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

async function isDirWritable(dirPath: S): Promise<boolean> {
  const st = await fs.stat(dirPath).catch(() => null);
  if (!st?.isDirectory()) return false;
  // Require at least one write bit so read-only dirs (e.g. 0o555) report non-writable even under uid 0.
  if ((st.mode & 0o222) === 0) return false;
  try {
    await fs.access(dirPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function probeLocalPushability(repoPath: S): Promise<{ pushable: boolean; detail: S }> {
  const resolved = path.resolve(repoPath);
  const directObjects = path.join(resolved, "objects");
  const dotGitDir = path.join(resolved, ".git");
  const dotGitObjects = path.join(dotGitDir, "objects");

  const directObjStat = await fs.stat(directObjects).catch(() => null);
  let gitDir = resolved;
  let objectsDir = directObjects;
  if (!directObjStat?.isDirectory()) {
    const dotObjStat = await fs.stat(dotGitObjects).catch(() => null);
    if (!dotObjStat?.isDirectory()) {
      return {
        pushable: false,
        detail: "Local repository objects/ directory not found; using internal mirror.",
      };
    }
    gitDir = dotGitDir;
    objectsDir = dotGitObjects;
  }

  const [repoWritable, objectsWritable] = await Promise.all([
    isDirWritable(gitDir),
    isDirWritable(objectsDir),
  ]);
  if (repoWritable && objectsWritable) {
    return { pushable: true, detail: "Local repository is readable and writable." };
  }
  return {
    pushable: false,
    detail:
      "Local repository is read-only; Thermite will mirror it internally and serve read-only clones over /git/runs/<runId>.git.",
  };
}

function buildHttpsReceivePackUrl(repoUrl: S): URL {
  const u = new URL(repoUrl);
  u.pathname = `${u.pathname.replace(/\/+$/, "")}/info/refs`;
  u.search = "?service=git-receive-pack";
  u.hash = "";
  return u;
}

async function probeHttpsPushability(
  repoUrl: S,
  auth: GitHttpsAuthContext | null,
  opts: ProbeRemoteAccessOptions,
  activeSecrets: readonly S[],
): Promise<{ pushable: boolean; detail: S; warning?: S }> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GIT_PREFLIGHT_TIMEOUT_MS;
  let currentUrl = buildHttpsReceivePackUrl(repoUrl);
  const initialOrigin = currentUrl.origin.toLowerCase();
  let sendAuth = auth !== null;
  const authHeaderValue = auth
    ? `Basic ${Buffer.from(`${auth.username}:${auth.token}`, "utf8").toString("base64")}`
    : null;

  try {
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const headers: Record<S, S> = {
        accept: "application/x-git-receive-pack-advertisement, */*;q=0.1",
        "user-agent": "git/thermite-preflight",
      };
      if (sendAuth && authHeaderValue) {
        headers.authorization = authHeaderValue;
      }

      res = await fetchFn(currentUrl.toString(), {
        method: "GET",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });

      const isRedirect =
        res.status === 301 ||
        res.status === 302 ||
        res.status === 303 ||
        res.status === 307 ||
        res.status === 308;

      if (!isRedirect) break;

      const loc = res.headers.get("location")?.trim();
      await res.body?.cancel().catch(() => undefined);
      if (!loc) {
        const msg = `Remote returned redirect (${res.status}) without Location header; falling back to internal mirror.`;
        return { pushable: false, detail: msg, warning: msg };
      }
      if (hop >= MAX_REDIRECTS) {
        const msg =
          "Remote exceeded maximum redirect hops during push check; falling back to internal mirror.";
        return { pushable: false, detail: msg, warning: msg };
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(loc, currentUrl);
      } catch {
        const msg =
          "Remote returned an invalid redirect URL during push check; falling back to internal mirror.";
        return { pushable: false, detail: msg, warning: msg };
      }

      if (nextUrl.username || nextUrl.password) {
        const msg =
          "Remote redirected to a URL containing embedded credentials; falling back to internal mirror.";
        return { pushable: false, detail: msg, warning: msg };
      }

      // Re-run SSRF check on every redirect hop before checking protocol downgrade.
      await assertSafeGitRemoteHost(nextUrl.toString(), {
        allowLoopback: opts.allowLoopback,
        resolveHost: opts.resolveHost,
      });

      if (
        nextUrl.protocol !== "https:" &&
        !(opts.allowLoopback && nextUrl.protocol === "http:" && isLoopbackGitHost(nextUrl.hostname))
      ) {
        const msg = `Remote redirected to unsupported protocol "${nextUrl.protocol}"; falling back to internal mirror.`;
        return { pushable: false, detail: msg, warning: msg };
      }

      // Strip Authorization unconditionally on cross-host / cross-origin redirects.
      if (nextUrl.origin.toLowerCase() !== initialOrigin) {
        sendAuth = false;
      }
      currentUrl = nextUrl;
    }

    if (!res) {
      const msg = "HTTPS pushability check produced no response; falling back to internal mirror.";
      return { pushable: false, detail: msg, warning: msg };
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    await res.body?.cancel().catch(() => undefined);

    if (
      res.status === 200 &&
      contentType.includes("application/x-git-receive-pack-advertisement")
    ) {
      return {
        pushable: true,
        detail: "HTTPS remote advertised git-receive-pack cleanly.",
      };
    }

    if (res.status === 401 || res.status === 403) {
      const msg = `Upstream HTTPS remote rejected push access (HTTP ${res.status}); Thermite will use an internal mirror and serve read-only clones over /git/runs/<runId>.git.`;
      return { pushable: false, detail: msg, warning: msg };
    }

    const msg = `Upstream HTTPS remote did not advertise git-receive-pack (HTTP ${res.status}${contentType ? `, content-type ${contentType}` : ""}); Thermite will use an internal mirror.`;
    return { pushable: false, detail: msg, warning: msg };
  } catch (err) {
    if (isThermiteError(err) && err.code === "VALIDATION_ERROR") {
      throw err;
    }
    const raw = err instanceof Error ? err.message : String(err);
    const scrubbed = scrubGitOutput(raw, activeSecrets);
    const msg = `HTTPS pushability check failed (${scrubbed}); Thermite will use an internal mirror.`;
    return { pushable: false, detail: msg, warning: msg };
  }
}

type ParsedSshTarget = R<{
  user?: S;
  host: S;
  port?: number;
  repoPath: S;
}>;

function parseSshRemoteTarget(repoUrl: S): ParsedSshTarget | null {
  const trimmed = repoUrl.trim();
  if (/^ssh:\/\//i.test(trimmed)) {
    const u = URL.parse(trimmed);
    if (u?.protocol !== "ssh:") return null;
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (!host || host.startsWith("-")) return null;
    const user = u.username ? decodeURIComponent(u.username) : undefined;
    if (user?.startsWith("-")) return null;
    const rawPath = decodeURIComponent(u.pathname);
    const repoPath = rawPath.startsWith("/~") ? rawPath.slice(1) : rawPath;
    if (!repoPath || /[\0\r\n]/.test(repoPath)) return null;
    const port = u.port ? Number(u.port) : undefined;
    return {
      ...(user ? { user } : {}),
      host,
      ...(port !== undefined && Number.isFinite(port) ? { port } : {}),
      repoPath,
    };
  }

  const scp = SCP_REMOTE_RE.exec(trimmed);
  if (!scp) return null;
  const user = scp[1] ?? "";
  const host = (scp[2] ?? "").replace(/^\[|\]$/g, "");
  const repoPath = scp[3] ?? "";
  if (
    !user ||
    user.startsWith("-") ||
    !host ||
    host.startsWith("-") ||
    !repoPath ||
    /[\0\r\n]/.test(repoPath)
  ) {
    return null;
  }
  return { user, host, repoPath };
}

async function probeSshPushability(
  repoUrl: S,
  auth: GitSshAuthContext | null,
  opts: ProbeRemoteAccessOptions,
  activeSecrets: readonly S[],
): Promise<{ pushable: boolean; detail: S; warning?: S }> {
  if (!auth) {
    const msg =
      "No SSH key credential configured for push check; Thermite will use an internal mirror.";
    return { pushable: false, detail: msg, warning: msg };
  }
  const target = parseSshRemoteTarget(repoUrl);
  if (!target) {
    throw valE("Invalid SSH repository URL.");
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_GIT_PREFLIGHT_TIMEOUT_MS;
  const connectTimeoutSec = Math.max(1, Math.min(30, Math.ceil(timeoutMs / 1000)));
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-git-ssh-"));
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

    const sshArgs: S[] = [
      "-i",
      keyPath,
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
      `ConnectTimeout=${connectTimeoutSec}`,
      "-o",
      `StrictHostKeyChecking=${hasKnownHosts ? "yes" : "accept-new"}`,
      "-o",
      `UserKnownHostsFile=${knownHostsPath}`,
      "-o",
      "LogLevel=ERROR",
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
      sshArgs.push("-o", "BatchMode=yes");
    }

    if (target.port !== undefined) {
      sshArgs.push("-p", String(target.port));
    }

    const dest = target.user ? `${target.user}@${target.host}` : target.host;
    const remoteCmd = `git-receive-pack ${shellQuote(target.repoPath)}`;
    sshArgs.push("--", dest, remoteCmd);

    const sshBin = opts.sshBin ?? "ssh";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...opts.env,
      ...extraEnv,
      GIT_TERMINAL_PROMPT: "0",
    };

    const result = await new Promise<{
      code: number | null;
      stdoutBuf: Buffer;
      stderr: S;
      timedOut: boolean;
      spawnError?: Error;
    }>((resolve) => {
      const child = spawn(sshBin, sshArgs, { env, stdio: ["pipe", "pipe", "pipe"] });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let timedOut = false;
      let settled = false;
      let stdinFlushed = false;

      const flushClientStdin = () => {
        if (stdinFlushed) return;
        stdinFlushed = true;
        // Send Git pkt-line flush "0000" after the server's ref advertisement so git-receive-pack
        // exits cleanly with zero ref mutations (matching half-duplex Git pack protocol turn order).
        child.stdin.end("0000");
      };

      const finish = (v: {
        code: number | null;
        stdoutBuf: Buffer;
        stderr: S;
        timedOut: boolean;
        spawnError?: Error;
      }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        if (!child.killed) child.kill("SIGTERM");
        setTimeout(() => {
          if (!child.killed) child.kill("SIGKILL");
        }, 500).unref();
      }, timeoutMs);
      timer.unref();

      child.stdout.on("data", (d: Buffer) => {
        if (outBytes < MAX_SSH_PROBE_BYTES) {
          const slice = d.subarray(0, MAX_SSH_PROBE_BYTES - outBytes);
          outChunks.push(slice);
          outBytes += slice.length;
        }
        if (!stdinFlushed) {
          const scan = parseReceivePackPktLines(Buffer.concat(outChunks));
          if (scan.sawFlush || scan.errMessage || scan.invalid || outBytes >= MAX_SSH_PROBE_BYTES) {
            flushClientStdin();
          }
        }
      });
      child.stderr.on("data", (d: Buffer) => {
        if (errBytes >= MAX_SSH_PROBE_BYTES) return;
        const slice = d.subarray(0, MAX_SSH_PROBE_BYTES - errBytes);
        errChunks.push(slice);
        errBytes += slice.length;
      });
      child.stdin.on("error", () => {
        // Ignore EPIPE when remote rejects before consuming flush packet.
      });
      child.once("error", (spawnError) => {
        finish({
          code: null,
          stdoutBuf: Buffer.concat(outChunks),
          stderr: Buffer.concat(errChunks).toString("utf8"),
          timedOut,
          spawnError,
        });
      });
      child.once("close", (code) => {
        finish({
          code,
          stdoutBuf: Buffer.concat(outChunks),
          stderr: Buffer.concat(errChunks).toString("utf8"),
          timedOut,
        });
      });
    });

    if (result.timedOut) {
      const msg =
        "SSH git-receive-pack push check timed out; Thermite will use an internal mirror.";
      return { pushable: false, detail: msg, warning: msg };
    }
    if (result.spawnError) {
      const scrubbed = scrubGitOutput(result.spawnError.message, activeSecrets);
      const msg = `SSH pushability check failed (${scrubbed}); Thermite will use an internal mirror.`;
      return { pushable: false, detail: msg, warning: msg };
    }

    const scan = parseReceivePackPktLines(result.stdoutBuf);
    const trimmedOut = result.stdoutBuf.toString("utf8").trim();
    if (
      result.code === 0 &&
      !scan.invalid &&
      !scan.errMessage &&
      (scan.sawFlush ||
        (result.stdoutBuf.length >= MAX_SSH_PROBE_BYTES && PKT_LINE_PREFIX_RE.test(trimmedOut)))
    ) {
      return {
        pushable: true,
        detail: "SSH remote accepted git-receive-pack advertisement cleanly.",
      };
    }

    const cleanedStderr = stripBenignSshWarnings(result.stderr);
    const reasonParts: S[] = [];
    if (scan.errMessage) reasonParts.push(scan.errMessage);
    if (cleanedStderr) reasonParts.push(cleanedStderr);
    if (reasonParts.length === 0 && trimmedOut) reasonParts.push(trimmedOut);
    if (result.code !== 0) reasonParts.push(`exit code ${String(result.code)}`);
    const reason = scrubGitOutput(
      reasonParts.join(" · ") || "unexpected empty response from git-receive-pack",
      activeSecrets,
    );
    const msg = `SSH remote rejected push access (${reason.slice(0, 240)}); Thermite will use an internal mirror.`;
    return { pushable: false, detail: msg, warning: msg };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

export async function probeRemoteAccess(
  repoUrl: S | undefined | null,
  auth: GitAuthContext | null,
  opts: ProbeRemoteAccessOptions = {},
): Promise<RemoteAccessProbeResult> {
  const now = opts.now ?? Date.now;
  const trimmed = repoUrl?.trim() ?? "";

  if (!trimmed) {
    const base: RemoteAccessProbeResult = {
      readable: true,
      pushable: false,
      resolvedGitMode: "internal_managed",
      pushCheckMethod: "none",
      warnings: [],
      detail:
        "No repository URL configured; Thermite will initialize an internal managed repository.",
      checkedAt: now(),
    };
    return applyRequireRemotePush(base, opts.requireRemotePush);
  }

  const validated = validateSafeRepoUrl(trimmed);
  if (!validated.ok) throw valE(validated.error);
  const parsed = validated.parsed;

  let canonicalLocalPath: S | undefined;
  if (parsed.transport === "local") {
    canonicalLocalPath = await assertSafeLocalGitPath(trimmed, {
      dataDir: opts.dataDir ?? process.env.THERMITE_DATA_DIR ?? "",
      ...(opts.allowLocal !== undefined ? { allowLocal: opts.allowLocal } : {}),
    });
  } else {
    await assertSafeGitRemoteHost(trimmed, {
      allowLoopback: opts.allowLoopback,
      resolveHost: opts.resolveHost,
    });
  }

  if (auth) {
    assertProbeAuthMatches(trimmed, auth, opts.allowLoopback);
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_GIT_PREFLIGHT_TIMEOUT_MS;
  const activeSecrets = extractAuthSecrets(auth);

  const effectiveRemoteUrl = canonicalLocalPath ?? trimmed;

  // 1. Readability check via non-mutating git ls-remote (10s default timeout).
  let lsOut: S;
  try {
    const res = await runGitWithAuth(
      ["ls-remote", "--heads", "--tags", "--symref", "--", effectiveRemoteUrl],
      {
        remoteUrl: effectiveRemoteUrl,
        auth,
        timeoutMs,
        allowLoopback: opts.allowLoopback,
        resolveHost: opts.resolveHost,
        env: opts.env,
        dataDir: opts.dataDir,
        allowLocal: opts.allowLocal,
      },
    );
    lsOut = res.stdout;
  } catch (err) {
    if (isThermiteError(err) && (err.code === "VALIDATION_ERROR" || err.code === "FORBIDDEN")) {
      throw err;
    }
    const raw = err instanceof Error ? err.message : String(err);
    const scrubbed = scrubGitOutput(raw, activeSecrets);
    const base: RemoteAccessProbeResult = {
      readable: false,
      pushable: false,
      resolvedGitMode: "internal_mirror",
      pushCheckMethod: "none",
      warnings: [`Upstream repository is not readable: ${scrubbed}`],
      detail: scrubbed,
      error: scrubbed,
      checkedAt: now(),
    };
    return applyRequireRemotePush(base, opts.requireRemotePush);
  }

  const summary = parseLsRemoteSummary(lsOut);

  // 2. Non-mutating pushability probe per transport (0 remote refs created/modified/deleted).
  if (parsed.transport === "local") {
    const localRes = await probeLocalPushability(canonicalLocalPath ?? parsed.repoPath);
    const base: RemoteAccessProbeResult = {
      readable: true,
      pushable: localRes.pushable,
      resolvedGitMode: localRes.pushable ? "remote_push" : "internal_mirror",
      pushCheckMethod: "local_fs",
      warnings: localRes.pushable ? [] : [localRes.detail],
      detail: localRes.detail,
      ...summary,
      checkedAt: now(),
    };
    return applyRequireRemotePush(base, opts.requireRemotePush);
  }

  if (parsed.transport === "https") {
    const httpsRes = await probeHttpsPushability(
      trimmed,
      auth?.kind === "https_pat" ? auth : null,
      opts,
      activeSecrets,
    );
    const base: RemoteAccessProbeResult = {
      readable: true,
      pushable: httpsRes.pushable,
      resolvedGitMode: httpsRes.pushable ? "remote_push" : "internal_mirror",
      pushCheckMethod: "https_receive_pack",
      warnings: httpsRes.warning ? [httpsRes.warning] : [],
      detail: httpsRes.detail,
      ...summary,
      checkedAt: now(),
    };
    return applyRequireRemotePush(base, opts.requireRemotePush);
  }

  const sshRes = await probeSshPushability(
    trimmed,
    auth?.kind === "ssh_key" ? auth : null,
    opts,
    activeSecrets,
  );
  const base: RemoteAccessProbeResult = {
    readable: true,
    pushable: sshRes.pushable,
    resolvedGitMode: sshRes.pushable ? "remote_push" : "internal_mirror",
    pushCheckMethod: "ssh_receive_pack",
    warnings: sshRes.warning ? [sshRes.warning] : [],
    detail: sshRes.detail,
    ...summary,
    checkedAt: now(),
  };
  return applyRequireRemotePush(base, opts.requireRemotePush);
}

function cacheKeyOf(repoUrl: S | undefined | null, credentialId?: S | null): S {
  const urlPart = repoUrl?.trim() ?? "";
  const credPart = credentialId?.trim() ?? "";
  return `${urlPart}\0${credPart}`;
}

export function createGitPreflightCache(opts: GitPreflightCacheOptions = {}): GitPreflightCache {
  const ttlMs = opts.ttlMs ?? DEFAULT_GIT_PREFLIGHT_CACHE_TTL_MS;
  const maxEntries = Math.max(1, opts.maxEntries ?? 256);
  const now = opts.now ?? Date.now;

  const entries = new Map<S, { result: RemoteAccessProbeResult; expiresAt: number }>();
  const inflight = new Map<S, Promise<RemoteAccessProbeResult>>();

  const prune = (ts: number) => {
    for (const [k, v] of entries) {
      if (v.expiresAt <= ts) entries.delete(k);
    }
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  };

  return {
    get size() {
      prune(now());
      return entries.size;
    },
    get(repoUrl, credentialId, requireRemotePush) {
      const ts = now();
      const key = cacheKeyOf(repoUrl, credentialId);
      const hit = entries.get(key);
      if (!hit) return undefined;
      if (hit.expiresAt <= ts) {
        entries.delete(key);
        return undefined;
      }
      return applyRequireRemotePush(hit.result, requireRemotePush);
    },
    async probe(repoUrl, auth, probeOpts) {
      const credId = probeOpts?.credentialId ?? auth?.credentialId ?? null;
      const key = cacheKeyOf(repoUrl, credId);
      const ts = now();

      if (!probeOpts?.bypassCache) {
        const hit = entries.get(key);
        if (hit && hit.expiresAt > ts) {
          return applyRequireRemotePush(hit.result, probeOpts?.requireRemotePush);
        }
        if (hit) entries.delete(key);

        const pending = inflight.get(key);
        if (pending) {
          const base = await pending;
          return applyRequireRemotePush(base, probeOpts?.requireRemotePush);
        }
      }

      const {
        credentialId: _credId,
        bypassCache: _bypass,
        requireRemotePush,
        ...restOpts
      } = probeOpts ?? {};

      const run = probeRemoteAccess(repoUrl, auth, {
        ...restOpts,
        now,
        requireRemotePush: false,
      });
      if (!probeOpts?.bypassCache) inflight.set(key, run);

      try {
        const base = await run;
        const doneAt = now();
        entries.set(key, { result: base, expiresAt: doneAt + ttlMs });
        if (entries.size > maxEntries) prune(doneAt);
        return applyRequireRemotePush(base, requireRemotePush);
      } finally {
        if (inflight.get(key) === run) inflight.delete(key);
      }
    },
    invalidate(repoUrl, credentialId) {
      if (repoUrl === undefined && credentialId === undefined) {
        entries.clear();
        return;
      }
      if (repoUrl !== undefined && credentialId !== undefined) {
        entries.delete(cacheKeyOf(repoUrl, credentialId));
        return;
      }
      const targetUrl = repoUrl !== undefined ? `${repoUrl?.trim() ?? ""}\0` : null;
      const targetCred = credentialId !== undefined ? `\0${credentialId?.trim() ?? ""}` : null;
      for (const k of [...entries.keys()]) {
        if (targetUrl !== null && k.startsWith(targetUrl)) entries.delete(k);
        else if (targetCred !== null && k.endsWith(targetCred)) entries.delete(k);
      }
    },
    clear() {
      entries.clear();
      inflight.clear();
    },
  };
}
