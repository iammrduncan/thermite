export type GitTransport = "https" | "ssh" | "local";
export type GitCredentialKind = "https_pat" | "ssh_key";
export type GitForge = "github" | "gitlab" | "gitea" | "generic";

export type ParsedGitRemote = Readonly<{
  transport: GitTransport;
  host: string;
  port?: number;
  origin?: string;
  repoPath: string;
  hasEmbeddedCredentials: boolean;
  raw: string;
}>;

export type ValidateGitRemoteResult =
  Readonly<{ ok: true; parsed: ParsedGitRemote }> | Readonly<{ ok: false; error: string }>;

export type GitCredentialSummary = Readonly<{
  id: string;
  name: string;
  kind: GitCredentialKind;
  forge: GitForge | null;
  host: string;
  pathPrefix: string | null;
  username: string | null;
  sshPublicKey: string | null;
  fingerprint: string | null;
  knownHosts: string | null;
  apiBase: string | null;
  hasSecret: boolean;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}>;

export type GitCheckMatchedCredential = Readonly<{
  id: string;
  name: string;
  kind: GitCredentialKind;
  host: string;
  pathPrefix?: string | null;
}>;

export type GitCheckResult = Readonly<{
  ok: boolean;
  repoUrl?: string;
  scheme?: GitTransport;
  matchedCredential?: GitCheckMatchedCredential;
  summary: string;
  warnings?: readonly string[];
}>;

export type MatchGitCredentialResult = Readonly<{
  matched: GitCredentialSummary | null;
  error?: string;
}>;

const WHITESPACE_RE = /\s/;
const SCP_REMOTE_RE = /^([^/@\s]+)@(\[[^\]]+\]|[^/:\s]+):(.+)$/;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const PORT_443_SSH_ALIASES: ReadonlyArray<readonly [canonical: string, altHost: string]> = [
  ["github.com", "ssh.github.com"],
  ["gitlab.com", "altssh.gitlab.com"],
];

export function normalizeGitHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[") && trimmed.endsWith("]") && trimmed.length > 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function normalizePathPrefix(raw?: string | null): string | null {
  if (raw == null) return null;
  const cleaned = raw
    .trim()
    .replace(/\/+/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/g, "");
  return cleaned.length > 0 ? cleaned : null;
}

export function hostsMatchWithAliases(
  credHost: string,
  remoteHost: string,
  remotePort?: number,
): boolean {
  const a = normalizeGitHost(credHost);
  const b = normalizeGitHost(remoteHost);
  if (!a || !b) return false;
  if (a === b) return true;
  for (const [canonical, altHost] of PORT_443_SSH_ALIASES) {
    if (a === canonical && b === altHost) {
      return remotePort === 443;
    }
    if (a === altHost && b === canonical) {
      return remotePort === undefined || remotePort === 22 || remotePort === 443;
    }
  }
  return false;
}

function extractRawAuthority(urlWithScheme: string): string {
  const schemeSep = urlWithScheme.indexOf("://");
  if (schemeSep === -1) return "";
  const afterScheme = urlWithScheme.slice(schemeSep + 3);
  const authEnd = afterScheme.search(/[/?#]/);
  return authEnd === -1 ? afterScheme : afterScheme.slice(0, authEnd);
}

export function parseGitRemoteUrl(raw: string): ParsedGitRemote | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-") || hasControlChars(trimmed)) {
    return null;
  }

  if (/^file:\/\//i.test(trimmed)) {
    if (
      trimmed.includes("\\") ||
      trimmed.includes("?") ||
      trimmed.includes("#") ||
      /%(?![0-9A-Fa-f]{2})/.test(trimmed)
    ) {
      return null;
    }
    const match = /^file:\/\/([^/]*)(\/.*)$/i.exec(trimmed);
    if (!match) return null;
    const rawAuthority = match[1] ?? "";
    const rawPath = match[2] ?? "";
    if (rawAuthority.includes("@") || rawAuthority.includes(":")) return null;
    const host = rawAuthority.toLowerCase();
    if (host !== "" && host !== "localhost") return null;
    let repoPath: string;
    try {
      repoPath = decodeURIComponent(rawPath);
    } catch {
      return null;
    }
    if (!repoPath || repoPath.includes("\\") || hasControlChars(repoPath)) return null;
    return {
      transport: "local",
      host: "",
      repoPath,
      hasEmbeddedCredentials: false,
      raw: trimmed,
    };
  }

  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../")
  ) {
    return {
      transport: "local",
      host: "",
      repoPath: trimmed,
      hasEmbeddedCredentials: false,
      raw: trimmed,
    };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    if (WHITESPACE_RE.test(trimmed)) return null;
    try {
      const u = new URL(trimmed);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      const host = normalizeGitHost(u.hostname);
      if (!host) return null;
      const rawAuthority = extractRawAuthority(trimmed);
      const hasEmbeddedCredentials =
        rawAuthority.includes("@") || Boolean(u.username || u.password);
      const port = u.port ? Number(u.port) : undefined;
      const origin = `${u.protocol}//${u.host}`;
      const repoPath = normalizePathPrefix(u.pathname) ?? "";
      return {
        transport: "https",
        host,
        ...(port !== undefined ? { port } : {}),
        origin,
        repoPath,
        hasEmbeddedCredentials,
        raw: trimmed,
      };
    } catch {
      return null;
    }
  }

  if (/^ssh:\/\//i.test(trimmed)) {
    if (WHITESPACE_RE.test(trimmed)) return null;
    try {
      const u = new URL(trimmed);
      if (u.protocol !== "ssh:") return null;
      const host = normalizeGitHost(u.hostname);
      if (!host) return null;
      const rawAuthority = extractRawAuthority(trimmed);
      const atIdx = rawAuthority.lastIndexOf("@");
      const rawUserInfo = atIdx === -1 ? "" : rawAuthority.slice(0, atIdx);
      const hasEmbeddedCredentials = Boolean(u.password) || rawUserInfo.includes(":");
      const port = u.port ? Number(u.port) : undefined;
      const repoPath = normalizePathPrefix(u.pathname) ?? "";
      return {
        transport: "ssh",
        host,
        ...(port !== undefined ? { port } : {}),
        repoPath,
        hasEmbeddedCredentials,
        raw: trimmed,
      };
    } catch {
      return null;
    }
  }

  if (trimmed.includes("://")) {
    return null;
  }

  if (!WHITESPACE_RE.test(trimmed)) {
    const scp = SCP_REMOTE_RE.exec(trimmed);
    if (scp) {
      const userPart = scp[1] ?? "";
      const rawHost = scp[2] ?? "";
      const rawPath = scp[3] ?? "";
      if (!rawHost || rawHost.startsWith("-") || !rawPath || rawPath.startsWith("//")) {
        return null;
      }
      const host = normalizeGitHost(rawHost);
      if (!host) return null;
      const hasEmbeddedCredentials = userPart.includes(":");
      const repoPath = normalizePathPrefix(rawPath) ?? "";
      return {
        transport: "ssh",
        host,
        repoPath,
        hasEmbeddedCredentials,
        raw: trimmed,
      };
    }
  }

  return null;
}

export function validateSafeRepoUrl(raw: string): ValidateGitRemoteResult {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: "Repository URL is required." };
  }
  const parsed = parseGitRemoteUrl(raw);
  if (!parsed) {
    return {
      ok: false,
      error:
        "Invalid or unsupported repository URL. Use HTTPS (https://...), SSH (git@host:org/repo.git or ssh://...), or a local path.",
    };
  }
  if (parsed.hasEmbeddedCredentials) {
    return {
      ok: false,
      error:
        "Repository URLs must not contain embedded credentials. Store your token in Setup › Git & Sync instead.",
    };
  }
  return { ok: true, parsed };
}

const SAFE_GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;

export function isRemoteGitUrl(raw: string): boolean {
  const parsed = parseGitRemoteUrl(raw);
  return parsed !== null && (parsed.transport === "https" || parsed.transport === "ssh");
}

export function validateGitRef(
  raw: string,
): Readonly<{ ok: true; ref: string }> | Readonly<{ ok: false; error: string }> {
  if (typeof raw !== "string") {
    return { ok: false, error: "Git ref must be a string." };
  }
  if (hasControlChars(raw)) {
    return {
      ok: false,
      error:
        "Invalid Git ref. Use a branch name, tag, or commit SHA (for example, main, v1.0.0, or a commit hash).",
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Git ref cannot be empty." };
  }
  if (
    trimmed.startsWith("-") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("/.") ||
    trimmed.includes("@{") ||
    !SAFE_GIT_REF_RE.test(trimmed)
  ) {
    return {
      ok: false,
      error:
        "Invalid Git ref. Use a branch name, tag, or commit SHA (for example, main, v1.0.0, or a commit hash).",
    };
  }
  return { ok: true, ref: trimmed };
}

function compareUpdatedAtDesc(a: GitCredentialSummary, b: GitCredentialSummary): number {
  const aMs = Date.parse(a.updatedAt);
  const bMs = Date.parse(b.updatedAt);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return bMs - aMs;
  }
  if (a.updatedAt !== b.updatedAt) {
    return b.updatedAt.localeCompare(a.updatedAt);
  }
  return a.id.localeCompare(b.id);
}

export function matchGitCredential(
  remote: ParsedGitRemote,
  credentials: readonly GitCredentialSummary[],
  explicitId?: string | null,
): MatchGitCredentialResult {
  const pinnedId = typeof explicitId === "string" ? explicitId.trim() : "";

  if (pinnedId) {
    const cred = credentials.find((c) => c.id === pinnedId);
    if (!cred) {
      return { matched: null, error: `Git credential "${pinnedId}" was not found.` };
    }
    if (remote.transport === "local") {
      return {
        matched: null,
        error: `Git credential "${cred.name}" cannot be used with a local repository.`,
      };
    }
    const expectedKind: GitCredentialKind = remote.transport === "https" ? "https_pat" : "ssh_key";
    if (cred.kind !== expectedKind) {
      const credLabel = cred.kind === "https_pat" ? "HTTPS PAT" : "SSH key";
      const remoteLabel = remote.transport.toUpperCase();
      return {
        matched: null,
        error: `Git credential "${cred.name}" is an ${credLabel} and cannot be used with an ${remoteLabel} repository URL.`,
      };
    }
    if (!hostsMatchWithAliases(cred.host, remote.host, remote.port)) {
      return {
        matched: null,
        error: `Git credential "${cred.name}" is scoped to host "${cred.host}" and does not match repository host "${remote.host}".`,
      };
    }
    return { matched: cred };
  }

  if (remote.transport === "local") {
    return { matched: null };
  }

  const expectedKind: GitCredentialKind = remote.transport === "https" ? "https_pat" : "ssh_key";
  const normalizedRepoPath = normalizePathPrefix(remote.repoPath)?.toLowerCase() ?? "";

  const candidates: Array<{ cred: GitCredentialSummary; prefixLen: number }> = [];
  for (const cred of credentials) {
    if (cred.kind !== expectedKind) continue;
    if (!hostsMatchWithAliases(cred.host, remote.host, remote.port)) continue;
    const normPrefix = normalizePathPrefix(cred.pathPrefix);
    if (!normPrefix) {
      candidates.push({ cred, prefixLen: 0 });
      continue;
    }
    const prefixLower = normPrefix.toLowerCase();
    if (normalizedRepoPath === prefixLower || normalizedRepoPath.startsWith(`${prefixLower}/`)) {
      candidates.push({ cred, prefixLen: normPrefix.length });
    }
  }

  if (candidates.length === 0) {
    return { matched: null };
  }

  candidates.sort((a, b) => {
    if (a.prefixLen !== b.prefixLen) return b.prefixLen - a.prefixLen;
    if (a.cred.isDefault !== b.cred.isDefault) return a.cred.isDefault ? -1 : 1;
    return compareUpdatedAtDesc(a.cred, b.cred);
  });

  const best = candidates[0];
  return { matched: best ? best.cred : null };
}
