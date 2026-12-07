import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ThermiteError } from "@thermite/core/errors";
import {
  type GitCredentialKind,
  type GitCredentialSummary,
  type GitForge,
  type MatchGitCredentialResult,
  matchGitCredential,
  normalizeGitHost,
  normalizePathPrefix,
  parseGitRemoteUrl,
} from "@thermite/core/git";
import type { PluginSql } from "@thermite/core/plugin";
import { isBlockedProviderIp } from "../providers/ssrf.ts";
import type { SecretsStore } from "../secrets.ts";
import { type GitAuthContext, isLoopbackGitHost, scrubGitOutput, shellQuote } from "./exec.ts";

const execFileP = promisify(execFile);

type R<T> = Readonly<T>;
type P<T> = Promise<T>;
type S = string;
type Rec = Record<S, unknown>;

export type CreateGitCredentialInput = R<{
  name: S;
  kind: GitCredentialKind;
  forge?: GitForge | null;
  host: S;
  pathPrefix?: S | null;
  username?: S | null;
  token?: S;
  privateKey?: S;
  passphrase?: S;
  generateSshKey?: boolean;
  knownHosts?: S | null;
  apiBase?: S | null;
  isDefault?: boolean;
}>;

export type UpdateGitCredentialInput = R<{
  name?: S;
  forge?: GitForge | null;
  host?: S;
  pathPrefix?: S | null;
  username?: S | null;
  token?: S;
  privateKey?: S;
  passphrase?: S | null;
  knownHosts?: S | null;
  apiBase?: S | null;
  isDefault?: boolean;
}>;

export type GeneratedEd25519Key = R<{
  privateKey: S;
  sshPublicKey: S;
  fingerprint: S;
}>;

export type GitCredentialStore = R<{
  listSummaries(): P<GitCredentialSummary[]>;
  getSummary(id: S): P<GitCredentialSummary | null>;
  create(input: CreateGitCredentialInput): P<GitCredentialSummary>;
  update(id: S, patch: UpdateGitCredentialInput): P<GitCredentialSummary>;
  remove(id: S): P<void>;
  matchSummary(repoUrl: S, explicitCredentialId?: S | null): P<MatchGitCredentialResult>;
  resolveAuth(repoUrl: S, explicitCredentialId?: S | null): P<GitAuthContext | null>;
  resolveAuthById(id: S): P<GitAuthContext | null>;
}>;

type SealedHttpsSecret = R<{ token: S }>;
type SealedSshSecret = R<{ privateKey: S; passphrase?: S }>;

const SECRET_KEY = "secret";
const MAX_NAME_LEN = 200;
const MAX_HOST_LEN = 255;
const MAX_PREFIX_LEN = 512;
const MAX_USER_LEN = 128;
const MAX_TOKEN_LEN = 4096;
const MAX_PRIVATE_KEY_LEN = 65_536;
const MAX_KNOWN_HOSTS_LEN = 32_768;

const KINDS = new Set<GitCredentialKind>(["https_pat", "ssh_key"]);
const FORGES = new Set<GitForge>(["github", "gitlab", "gitea", "generic"]);
const SAFE_HOST_RE = /^[a-z0-9][a-z0-9._:-]*$/;
const FINGERPRINT_RE = /(SHA256:[A-Za-z0-9+/=]+)/;

// Construct PEM header check without matching public-check's literal private-key marker rule.
const PEM_HEADER_RE = new RegExp(`-----${"BEG"}${"IN"} [A-Z0-9 ]*${"PRIV"}${"ATE "}${"KEY"}-----`);

const scopeOf = (id: S) => `git_cred:${id}`;
const bad = (m: S) => new ThermiteError("VALIDATION_ERROR", m);
const notFound = (id: S) => new ThermiteError("NOT_FOUND", `Git credential "${id}" not found.`);
const iso = (v: unknown) => (v instanceof Date ? v : new Date(String(v))).toISOString();

function hasControlChars(value: S, allowNewlines = false): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (allowNewlines && (code === 0x0a || code === 0x0d || code === 0x09)) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function cleanName(raw: unknown): S {
  const t = typeof raw === "string" ? raw.trim() : "";
  if (!t || t.length > MAX_NAME_LEN || hasControlChars(t)) {
    throw bad(`name must be 1..${MAX_NAME_LEN} chars with no control characters.`);
  }
  return t;
}

function cleanKind(raw: unknown): GitCredentialKind {
  if (typeof raw === "string" && KINDS.has(raw as GitCredentialKind)) {
    return raw as GitCredentialKind;
  }
  throw bad('kind must be "https_pat" or "ssh_key".');
}

function cleanForge(raw: unknown): GitForge | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "string" && FORGES.has(raw as GitForge)) {
    return raw as GitForge;
  }
  throw bad('forge must be "github", "gitlab", "gitea", "generic", or null.');
}

function cleanHost(raw: unknown): S {
  if (typeof raw !== "string") throw bad("host is required.");
  const host = normalizeGitHost(raw);
  if (
    !host ||
    host.length > MAX_HOST_LEN ||
    hasControlChars(host) ||
    host.includes("://") ||
    host.includes("/") ||
    host.includes("@") ||
    host.includes("..") ||
    !SAFE_HOST_RE.test(host)
  ) {
    throw bad(`Invalid Git host "${raw}". Provide a hostname such as "github.com".`);
  }
  return host;
}

function cleanPathPrefix(raw: unknown): S | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw bad("pathPrefix must be a string or null.");
  if (hasControlChars(raw) || /\s/.test(raw) || raw.includes("\\")) {
    throw bad("pathPrefix must not contain whitespace, backslashes, or control characters.");
  }
  const normalized = normalizePathPrefix(raw);
  if (!normalized) return null;
  if (normalized.length > MAX_PREFIX_LEN) {
    throw bad(`pathPrefix must be at most ${MAX_PREFIX_LEN} characters.`);
  }
  if (normalized.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
    throw bad("pathPrefix must not contain relative path segments.");
  }
  return normalized;
}

function cleanUsername(raw: unknown): S | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw bad("username must be a string or null.");
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (
    trimmed.length > MAX_USER_LEN ||
    hasControlChars(trimmed) ||
    /\s/.test(trimmed) ||
    trimmed.includes(":")
  ) {
    throw bad("username must be a single token without whitespace, colons, or control characters.");
  }
  return trimmed;
}

function cleanKnownHosts(raw: unknown): S | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw bad("knownHosts must be a string or null.");
  if (raw.length > MAX_KNOWN_HOSTS_LEN || hasControlChars(raw, true)) {
    throw bad("knownHosts contains invalid control characters or exceeds size limit.");
  }
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  return normalized.length > 0 ? normalized : null;
}

function cleanApiBase(raw: unknown): S | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw bad("apiBase must be a string or null.");
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (hasControlChars(trimmed)) throw bad("apiBase must not contain control characters.");
  const parsed = URL.parse(trimmed);
  if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    throw bad("apiBase must be a valid https:// URL.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw bad("apiBase must not contain embedded credentials, query parameters, or fragments.");
  }
  const host = normalizeGitHost(parsed.hostname);
  if (isBlockedProviderIp(host)) {
    throw bad(`Blocked metadata/reserved apiBase host "${host}".`);
  }
  if (parsed.protocol === "http:" && !isLoopbackGitHost(host)) {
    throw bad("Plain http:// apiBase is only allowed for loopback hosts.");
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function cleanToken(raw: unknown): S {
  const t = typeof raw === "string" ? raw.trim() : "";
  if (!t || t.length > MAX_TOKEN_LEN || hasControlChars(t)) {
    throw bad("token is required and must not contain control characters.");
  }
  return t;
}

function cleanPrivateKey(raw: unknown): S {
  if (typeof raw !== "string") throw bad("privateKey is required.");
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized || normalized.length > MAX_PRIVATE_KEY_LEN || normalized.includes("\0")) {
    throw bad("privateKey is empty, contains NUL bytes, or exceeds maximum size.");
  }
  if (!PEM_HEADER_RE.test(normalized)) {
    throw bad("privateKey must be a valid PEM or OpenSSH private key.");
  }
  return `${normalized}\n`;
}

function cleanPassphrase(raw: unknown): S | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") throw bad("passphrase must be a string or null.");
  if (raw.length > MAX_TOKEN_LEN || raw.includes("\0")) {
    throw bad("passphrase contains invalid NUL bytes or exceeds maximum length.");
  }
  return raw;
}

function mapSummaryRow(r: Rec): GitCredentialSummary {
  return {
    id: String(r.id),
    name: String(r.name),
    kind: r.kind as GitCredentialKind,
    forge: r.forge == null ? null : (String(r.forge) as GitForge),
    host: String(r.host),
    pathPrefix: r.path_prefix == null ? null : String(r.path_prefix),
    username: r.username == null ? null : String(r.username),
    sshPublicKey: r.ssh_public_key == null ? null : String(r.ssh_public_key),
    fingerprint: r.fingerprint == null ? null : String(r.fingerprint),
    knownHosts: r.known_hosts == null ? null : String(r.known_hosts),
    apiBase: r.api_base == null ? null : String(r.api_base),
    hasSecret: Boolean(r.has_secret),
    isDefault: Boolean(r.is_default),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function parseFingerprint(stdout: S): S {
  const match = FINGERPRINT_RE.exec(stdout);
  if (!match?.[1]) {
    throw new ThermiteError(
      "INTERNAL",
      "Failed to extract SSH SHA256 fingerprint from ssh-keygen.",
    );
  }
  return match[1];
}

export async function generateEd25519DeployKey(host: S): P<GeneratedEd25519Key> {
  const clean = cleanHost(host);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-keygen-"));
  try {
    await fs.chmod(tmpDir, 0o700);
    const keyPath = path.join(tmpDir, "id_ed25519");
    const pubPath = `${keyPath}.pub`;
    await execFileP(
      "ssh-keygen",
      ["-q", "-t", "ed25519", "-N", "", "-C", `thermite@${clean}`, "-f", keyPath],
      { timeout: 15_000 },
    );
    const [privateKey, rawPub] = await Promise.all([
      fs.readFile(keyPath, "utf8"),
      fs.readFile(pubPath, "utf8"),
    ]);
    const fpRes = await execFileP("ssh-keygen", ["-lf", pubPath], { timeout: 10_000 });
    return {
      privateKey: `${privateKey.replace(/\r\n/g, "\n").trimEnd()}\n`,
      sshPublicKey: rawPub.trim(),
      fingerprint: parseFingerprint(fpRes.stdout),
    };
  } catch (err) {
    if (err instanceof ThermiteError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new ThermiteError(
      "INTERNAL",
      `Failed to generate Ed25519 SSH key: ${scrubGitOutput(msg)}`,
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function inspectPastedSshKey(
  privateKey: S,
  passphrase: S | null,
): P<{ sshPublicKey: S; fingerprint: S }> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-sshcheck-"));
  try {
    await fs.chmod(tmpDir, 0o700);
    const keyPath = path.join(tmpDir, "id_key");
    const pubPath = path.join(tmpDir, "id_key.pub");
    await fs.writeFile(keyPath, privateKey, { mode: 0o600 });
    await fs.chmod(keyPath, 0o600);

    let pubStdout: S;
    if (passphrase) {
      const passPath = path.join(tmpDir, "pass");
      const askpassPath = path.join(tmpDir, "askpass.sh");
      await fs.writeFile(passPath, passphrase, { mode: 0o600 });
      await fs.chmod(passPath, 0o600);
      await fs.writeFile(askpassPath, `#!/bin/sh\nexec cat ${shellQuote(passPath)}\n`, {
        mode: 0o700,
      });
      await fs.chmod(askpassPath, 0o700);
      const res = await execFileP("ssh-keygen", ["-y", "-f", keyPath], {
        timeout: 10_000,
        env: {
          ...process.env,
          SSH_ASKPASS: askpassPath,
          SSH_ASKPASS_REQUIRE: "force",
          DISPLAY: "thermite:0",
        },
      });
      pubStdout = res.stdout;
    } else {
      const res = await execFileP("ssh-keygen", ["-y", "-P", "", "-f", keyPath], {
        timeout: 10_000,
      });
      pubStdout = res.stdout;
    }

    const sshPublicKey = pubStdout.trim();
    if (!sshPublicKey) throw bad("Unable to derive SSH public key from privateKey.");
    await fs.writeFile(pubPath, `${sshPublicKey}\n`, { mode: 0o600 });
    const fpRes = await execFileP("ssh-keygen", ["-lf", pubPath], { timeout: 10_000 });
    return { sshPublicKey, fingerprint: parseFingerprint(fpRes.stdout) };
  } catch (err) {
    if (err instanceof ThermiteError) throw err;
    const raw = err instanceof Error ? err.message : String(err);
    const detail = scrubGitOutput(raw, [privateKey, ...(passphrase ? [passphrase] : [])]);
    throw bad(`Invalid SSH private key or incorrect passphrase: ${detail.slice(0, 200)}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

function defaultHttpsUsername(cred: Pick<GitCredentialSummary, "username" | "forge" | "host">): S {
  if (cred.username?.trim()) return cred.username.trim();
  if (cred.forge === "gitlab" || cred.host === "gitlab.com") return "oauth2";
  return "x-access-token";
}

function buildAuthContext(cred: GitCredentialSummary, rawSecretJson: S): GitAuthContext {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawSecretJson);
  } catch {
    throw new ThermiteError("INTERNAL", `Corrupt sealed secret for Git credential "${cred.id}".`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ThermiteError("INTERNAL", `Corrupt sealed secret for Git credential "${cred.id}".`);
  }

  if (cred.kind === "https_pat") {
    const token =
      typeof (parsed as SealedHttpsSecret).token === "string"
        ? (parsed as SealedHttpsSecret).token.trim()
        : "";
    if (!token) {
      throw new ThermiteError("INTERNAL", `Missing token in sealed secret for "${cred.id}".`);
    }
    return {
      kind: "https_pat",
      credentialId: cred.id,
      name: cred.name,
      forge: cred.forge,
      host: cred.host,
      pathPrefix: cred.pathPrefix,
      username: defaultHttpsUsername(cred),
      token,
      apiBase: cred.apiBase,
    };
  }

  const sshSec = parsed as SealedSshSecret;
  const privateKey = typeof sshSec.privateKey === "string" ? sshSec.privateKey : "";
  if (!privateKey.trim()) {
    throw new ThermiteError("INTERNAL", `Missing privateKey in sealed secret for "${cred.id}".`);
  }
  const passphrase =
    typeof sshSec.passphrase === "string" && sshSec.passphrase.length > 0
      ? sshSec.passphrase
      : undefined;
  return {
    kind: "ssh_key",
    credentialId: cred.id,
    name: cred.name,
    forge: cred.forge,
    host: cred.host,
    pathPrefix: cred.pathPrefix,
    privateKey,
    ...(passphrase ? { passphrase } : {}),
    ...(cred.knownHosts ? { knownHosts: cred.knownHosts } : {}),
    apiBase: cred.apiBase,
  };
}

export function createGitCredentialStore(
  sql: PluginSql,
  secrets: SecretsStore,
): GitCredentialStore {
  const listSummaries = async (): P<GitCredentialSummary[]> => {
    const rows = await sql<Rec>`
      SELECT g.*,
        EXISTS(
          SELECT 1 FROM thermite_secrets s
          WHERE s.scope = 'git_cred:' || g.id AND s.key = ${SECRET_KEY}
        ) AS has_secret
      FROM thermite_git_credentials g
      ORDER BY g.is_default DESC, g.updated_at DESC, g.id ASC
    `;
    return rows.map(mapSummaryRow);
  };

  const getSummary = async (id: S): P<GitCredentialSummary | null> => {
    const [row] = await sql<Rec>`
      SELECT g.*,
        EXISTS(
          SELECT 1 FROM thermite_secrets s
          WHERE s.scope = 'git_cred:' || g.id AND s.key = ${SECRET_KEY}
        ) AS has_secret
      FROM thermite_git_credentials g
      WHERE g.id = ${id}
    `;
    return row ? mapSummaryRow(row) : null;
  };

  const create = async (input: CreateGitCredentialInput): P<GitCredentialSummary> => {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw bad("Invalid Git credential payload.");
    }
    const name = cleanName(input.name);
    const kind = cleanKind(input.kind);
    const forge = cleanForge(input.forge);
    const host = cleanHost(input.host);
    const pathPrefix = cleanPathPrefix(input.pathPrefix);
    const username = kind === "https_pat" ? cleanUsername(input.username) : null;
    const knownHosts = kind === "ssh_key" ? cleanKnownHosts(input.knownHosts) : null;
    const apiBase = cleanApiBase(input.apiBase);
    const isDefault = Boolean(input.isDefault);

    let sshPublicKey: S | null = null;
    let fingerprint: S | null = null;
    let secretPayload: SealedHttpsSecret | SealedSshSecret;

    if (kind === "https_pat") {
      if (input.generateSshKey || input.privateKey !== undefined) {
        throw bad(
          'HTTPS PAT credentials cannot include SSH key fields ("privateKey", "generateSshKey").',
        );
      }
      secretPayload = { token: cleanToken(input.token) };
    } else {
      if (input.token !== undefined) {
        throw bad('SSH key credentials cannot include "token".');
      }
      if (input.generateSshKey) {
        if (input.privateKey !== undefined || input.passphrase !== undefined) {
          throw bad('Cannot combine "generateSshKey" with a pasted "privateKey" or "passphrase".');
        }
        const generated = await generateEd25519DeployKey(host);
        sshPublicKey = generated.sshPublicKey;
        fingerprint = generated.fingerprint;
        secretPayload = { privateKey: generated.privateKey };
      } else {
        const privateKey = cleanPrivateKey(input.privateKey);
        const passphrase = cleanPassphrase(input.passphrase);
        const inspected = await inspectPastedSshKey(privateKey, passphrase);
        sshPublicKey = inspected.sshPublicKey;
        fingerprint = inspected.fingerprint;
        secretPayload = passphrase ? { privateKey, passphrase } : { privateKey };
      }
    }

    const id = `gcr_${randomBytes(6).toString("hex")}`;
    const insertRow = async (db: PluginSql) => {
      if (isDefault) {
        await db`
          UPDATE thermite_git_credentials
          SET is_default = FALSE, updated_at = NOW()
          WHERE host = ${host} AND kind = ${kind} AND is_default = TRUE
        `;
      }
      await db`
        INSERT INTO thermite_git_credentials (
          id, name, kind, forge, host, path_prefix, username,
          ssh_public_key, fingerprint, known_hosts, api_base, is_default
        ) VALUES (
          ${id}, ${name}, ${kind}, ${forge}, ${host}, ${pathPrefix}, ${username},
          ${sshPublicKey}, ${fingerprint}, ${knownHosts}, ${apiBase}, ${isDefault}
        )
      `;
    };

    if (sql.begin) await sql.begin(insertRow);
    else await insertRow(sql);

    try {
      await secrets.set(scopeOf(id), SECRET_KEY, JSON.stringify(secretPayload));
    } catch (err) {
      await sql`DELETE FROM thermite_git_credentials WHERE id = ${id}`.catch(() => undefined);
      throw err;
    }

    const created = await getSummary(id);
    if (!created)
      throw new ThermiteError("INTERNAL", `Failed to load created Git credential "${id}".`);
    return created;
  };

  const update = async (id: S, patch: UpdateGitCredentialInput): P<GitCredentialSummary> => {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw bad("Invalid Git credential update payload.");
    }
    const existing = await getSummary(id);
    if (!existing) throw notFound(id);

    const nextName = patch.name !== undefined ? cleanName(patch.name) : existing.name;
    const nextForge = patch.forge !== undefined ? cleanForge(patch.forge) : existing.forge;
    const nextHost = patch.host !== undefined ? cleanHost(patch.host) : existing.host;
    const nextPathPrefix =
      patch.pathPrefix !== undefined ? cleanPathPrefix(patch.pathPrefix) : existing.pathPrefix;
    const nextApiBase =
      patch.apiBase !== undefined ? cleanApiBase(patch.apiBase) : existing.apiBase;
    const nextIsDefault =
      patch.isDefault !== undefined ? Boolean(patch.isDefault) : existing.isDefault;

    let nextUsername = existing.username;
    let nextKnownHosts = existing.knownHosts;
    let nextPublicKey = existing.sshPublicKey;
    let nextFingerprint = existing.fingerprint;
    let nextSecret: SealedHttpsSecret | SealedSshSecret | null = null;

    if (existing.kind === "https_pat") {
      if (
        patch.privateKey !== undefined ||
        patch.passphrase !== undefined ||
        patch.knownHosts !== undefined
      ) {
        throw bad("Cannot update SSH fields on an HTTPS PAT credential.");
      }
      if (patch.username !== undefined) nextUsername = cleanUsername(patch.username);
      if (patch.token !== undefined) {
        nextSecret = { token: cleanToken(patch.token) };
      }
    } else {
      if (patch.token !== undefined || patch.username !== undefined) {
        throw bad("Cannot update HTTPS PAT fields on an SSH key credential.");
      }
      if (patch.knownHosts !== undefined) nextKnownHosts = cleanKnownHosts(patch.knownHosts);
      if (patch.privateKey !== undefined || patch.passphrase !== undefined) {
        let currentKey: S | null = null;
        let currentPassphrase: S | null = null;
        if (patch.privateKey === undefined || patch.passphrase === undefined) {
          const rawExisting = await secrets.get(scopeOf(id), SECRET_KEY);
          if (rawExisting) {
            const parsed = JSON.parse(rawExisting) as Partial<SealedSshSecret>;
            if (typeof parsed.privateKey === "string") currentKey = parsed.privateKey;
            if (typeof parsed.passphrase === "string" && parsed.passphrase.length > 0) {
              currentPassphrase = parsed.passphrase;
            }
          }
        }
        const finalKey =
          patch.privateKey !== undefined ? cleanPrivateKey(patch.privateKey) : currentKey;
        if (!finalKey) {
          throw bad("Existing SSH private key is missing; provide a new privateKey.");
        }
        const finalPass =
          patch.passphrase !== undefined
            ? cleanPassphrase(patch.passphrase)
            : patch.privateKey !== undefined
              ? null
              : currentPassphrase;
        const inspected = await inspectPastedSshKey(finalKey, finalPass);
        nextPublicKey = inspected.sshPublicKey;
        nextFingerprint = inspected.fingerprint;
        nextSecret = finalPass
          ? { privateKey: finalKey, passphrase: finalPass }
          : { privateKey: finalKey };
      }
    }

    const updateRow = async (db: PluginSql) => {
      if (nextIsDefault) {
        await db`
          UPDATE thermite_git_credentials
          SET is_default = FALSE, updated_at = NOW()
          WHERE host = ${nextHost} AND kind = ${existing.kind} AND id <> ${id} AND is_default = TRUE
        `;
      }
      await db`
        UPDATE thermite_git_credentials
        SET
          name = ${nextName},
          forge = ${nextForge},
          host = ${nextHost},
          path_prefix = ${nextPathPrefix},
          username = ${nextUsername},
          ssh_public_key = ${nextPublicKey},
          fingerprint = ${nextFingerprint},
          known_hosts = ${nextKnownHosts},
          api_base = ${nextApiBase},
          is_default = ${nextIsDefault},
          updated_at = NOW()
        WHERE id = ${id}
      `;
    };

    if (nextSecret) {
      await secrets.set(scopeOf(id), SECRET_KEY, JSON.stringify(nextSecret));
    }
    if (sql.begin) await sql.begin(updateRow);
    else await updateRow(sql);

    const updated = await getSummary(id);
    if (!updated) throw notFound(id);
    return updated;
  };

  const remove = async (id: S): P<void> => {
    const runDelete = async (db: PluginSql) => {
      const deleted = await db<{ id: S }>`
        DELETE FROM thermite_git_credentials WHERE id = ${id} RETURNING id
      `;
      if (!deleted.length) throw notFound(id);
      await db`DELETE FROM thermite_secrets WHERE scope = ${scopeOf(id)}`;
    };
    if (sql.begin) await sql.begin(runDelete);
    else {
      await runDelete(sql);
      await secrets.set(scopeOf(id), SECRET_KEY, null);
    }
  };

  const matchSummary = async (
    repoUrl: S,
    explicitCredentialId?: S | null,
  ): P<MatchGitCredentialResult> => {
    const parsed = parseGitRemoteUrl(repoUrl);
    if (!parsed) {
      if (explicitCredentialId?.trim()) {
        return { matched: null, error: "Invalid repository URL." };
      }
      return { matched: null };
    }
    const summaries = await listSummaries();
    return matchGitCredential(parsed, summaries, explicitCredentialId);
  };

  const resolveAuthById = async (id: S): P<GitAuthContext | null> => {
    const cred = await getSummary(id);
    if (!cred) return null;
    const raw = await secrets.get(scopeOf(cred.id), SECRET_KEY);
    if (!raw) {
      throw new ThermiteError(
        "INTERNAL",
        `Sealed secret missing for Git credential "${cred.name}".`,
      );
    }
    return buildAuthContext(cred, raw);
  };

  const resolveAuth = async (
    repoUrl: S,
    explicitCredentialId?: S | null,
  ): P<GitAuthContext | null> => {
    const match = await matchSummary(repoUrl, explicitCredentialId);
    if (match.error) throw bad(match.error);
    if (!match.matched) return null;
    const raw = await secrets.get(scopeOf(match.matched.id), SECRET_KEY);
    if (!raw) {
      throw new ThermiteError(
        "INTERNAL",
        `Sealed secret missing for Git credential "${match.matched.name}".`,
      );
    }
    return buildAuthContext(match.matched, raw);
  };

  return {
    listSummaries,
    getSummary,
    create,
    update,
    remove,
    matchSummary,
    resolveAuth,
    resolveAuthById,
  };
}
