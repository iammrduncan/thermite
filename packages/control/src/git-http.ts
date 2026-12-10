import { spawn } from "node:child_process";
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import type { ExecutionRole } from "@thermite/core/machine";
import type { PluginSql } from "@thermite/core/plugin";
import { evaluatePolicy, isGrantActive, type PolicyGrant } from "@thermite/core/policy";
import {
  assertNotInternalCaller,
  parseCookies,
  SESSION_COOKIE_NAME,
  sha256Hex,
} from "./auth/index.ts";

export const HIDDEN_MIRROR_PREFIX = "hidden-" as const;

export function hiddenMirrorRepoId(runId: string): string {
  const clean = runId.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "");
  return `${HIDDEN_MIRROR_PREFIX}${clean || "run"}`;
}

export function isHiddenMirrorRepoId(repoId: string): boolean {
  return repoId.startsWith(HIDDEN_MIRROR_PREFIX);
}

export type JobTokenIssueParams = Readonly<{
  jobId: string;
  machineId: string;
  repoId: string;
  ttlMs?: number;
  hidden?: boolean;
  executionRole?: ExecutionRole;
}>;
export type ValidatedJobToken = Readonly<{
  jobId: string;
  machineId: string;
  repoId: string;
  hidden: boolean;
  executionRole?: ExecutionRole;
}>;
export type JobTokenStore = {
  issue(params: JobTokenIssueParams): string;
  validate(token: string, repoId: string): boolean;
  validateForJob(token: string, jobId: string): ValidatedJobToken | null;
  revoke(token: string): void;
};
export type JobTokenStoreOptions = Readonly<{
  now?: () => number;
  defaultTtlMs?: number;
  signingKey?: Buffer | Uint8Array;
  isJobFinished?: (jobId: string) => boolean;
}>;
export type ResolvedRunGitTarget = Readonly<{
  runId: string;
  campaignId?: string;
  repoId?: string;
  bareRepoPath?: string | null;
}>;
export type ResolvedGrantToken = Readonly<{
  principalId: string;
  grant: PolicyGrant;
}>;
export type GitCloneAuditEntry = Readonly<{
  at: number;
  action: "git.clone";
  capability: "runs:read";
  principalId: string;
  principalKind: string;
  grantId: string | null;
  ok: boolean;
  errorCode?: string | null;
  scope: Readonly<{ runId: string; campaignId?: string; endpoint: string }>;
}>;
export type GitHttpHandlerOptions = Readonly<{
  reposDir: string;
  validateToken: (token: string, repoId: string) => boolean | Promise<boolean>;
  sql?: PluginSql;
  authenticateGrantToken?: (
    token: string,
    nowMs: number,
  ) => Promise<ResolvedGrantToken | null> | ResolvedGrantToken | null;
  resolveRun?: (
    runId: string,
  ) => Promise<ResolvedRunGitTarget | null | undefined> | ResolvedRunGitTarget | null | undefined;
  onAudit?: (entry: GitCloneAuditEntry) => void | Promise<void>;
  now?: () => number;
}>;

const REPO_ID_RE = /^[a-zA-Z0-9._-]+$/;
const RUN_GIT_ROUTE_RE =
  /^\/git\/runs\/([^/]+)\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/;
const GIT_ROUTE_RE = /^\/git\/([^/]+)\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/;
const UPLOAD_PACK_HEADER = "001e# service=git-upload-pack\n0000";
const UPLOAD_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.sshCommand=false",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "uploadpack.allowReachableSHA1InWant=true",
  "-c",
  "uploadpack.allowAnySHA1InWant=true",
  "upload-pack",
  "--stateless-rpc",
];
const TOKEN_V2_PREFIX = "thm_git_v2.";
const MAX_REVOKED_TOKENS = 4_096;
const hashTok = (t: string) => createHash("sha256").update(t).digest("hex");

export function sanitizeGitProtocolHeader(
  raw: string | readonly string[] | undefined,
): "version=1" | "version=2" | undefined {
  const first = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = typeof first === "string" ? first.trim() : "";
  if (trimmed === "version=1" || trimmed === "version=2") return trimmed;
  return undefined;
}

function safeHideRefSegment(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed.includes("..") ||
    !REPO_ID_RE.test(trimmed) ||
    trimmed.startsWith("-") ||
    trimmed.endsWith(".lock")
  ) {
    return null;
  }
  return trimmed;
}

export function buildRunUploadPackArgs(runId: string, campaignId?: string): string[] {
  const safeRunId = safeHideRefSegment(runId);
  const safeCampaignId = campaignId ? safeHideRefSegment(campaignId) : null;
  const args = [
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.sshCommand=false",
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "uploadpack.allowAnySHA1InWant=false",
    "-c",
    "uploadpack.allowTipSHA1InWant=false",
    "-c",
    "uploadpack.allowReachableSHA1InWant=false",
    "-c",
    "transfer.hideRefs=refs/thermite/alternates/",
    "-c",
    "transfer.hideRefs=refs/thermite/runs/",
  ];
  if (safeRunId) {
    args.push("-c", `transfer.hideRefs=!refs/thermite/runs/${safeRunId}/`);
  }
  args.push("-c", "transfer.hideRefs=refs/heads/thermite/");
  if (safeRunId && safeCampaignId) {
    args.push("-c", `transfer.hideRefs=!refs/heads/thermite/${safeCampaignId}/${safeRunId}`);
  }
  args.push("upload-pack", "--stateless-rpc");
  return args;
}

export function deriveGitTokenKey(masterKey: Buffer | Uint8Array): Buffer {
  return Buffer.from(hkdfSync("sha256", masterKey, "thermite-v1", "wire-git-token-v1", 32));
}

type GitTokenV2Payload = {
  j: string;
  m: string;
  r: string;
  e: number;
  n: string;
  h?: 1;
  x?: ExecutionRole;
};

export function createJobTokenStore(opts?: JobTokenStoreOptions): JobTokenStore {
  const now = opts?.now ?? (() => Date.now());
  const ttl = opts?.defaultTtlMs ?? 15 * 60_000;
  const signingKey = opts?.signingKey ? Buffer.from(opts.signingKey) : null;
  const isJobFinished = opts?.isJobFinished;
  const map = new Map<
    string,
    {
      repoId: string;
      jobId: string;
      machineId: string;
      expiresAt: number;
      hidden: boolean;
      executionRole?: ExecutionRole;
    }
  >();
  const revoked = new Map<string, number>();

  const pruneRevoked = (ts: number) => {
    for (const [k, exp] of revoked) {
      if (exp <= ts) revoked.delete(k);
    }
    while (revoked.size > MAX_REVOKED_TOKENS) {
      const oldest = revoked.keys().next().value;
      if (oldest === undefined) break;
      revoked.delete(oldest);
    }
  };

  const parseV2 = (token: string): GitTokenV2Payload | null => {
    if (!signingKey || !token.startsWith(TOKEN_V2_PREFIX)) return null;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "thm_git_v2" || !parts[1] || !parts[2]) return null;
    const [, payloadB64, sigB64] = parts;
    const expected = createHmac("sha256", signingKey).update(payloadB64).digest();
    const actual = Buffer.from(sigB64, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    try {
      const parsed = JSON.parse(
        Buffer.from(payloadB64, "base64url").toString("utf8"),
      ) as Partial<GitTokenV2Payload>;
      if (
        typeof parsed.j !== "string" ||
        !parsed.j ||
        typeof parsed.m !== "string" ||
        !parsed.m ||
        typeof parsed.r !== "string" ||
        !parsed.r ||
        typeof parsed.e !== "number" ||
        !Number.isFinite(parsed.e)
      ) {
        return null;
      }
      return parsed as GitTokenV2Payload;
    } catch {
      return null;
    }
  };

  return {
    issue(p) {
      const expiresAt = now() + (p.ttlMs ?? ttl);
      const isHidden = p.hidden ?? isHiddenMirrorRepoId(p.repoId);
      if (signingKey) {
        const payload: GitTokenV2Payload = {
          j: p.jobId,
          m: p.machineId,
          r: p.repoId,
          e: expiresAt,
          n: randomBytes(8).toString("base64url"),
          ...(isHidden ? { h: 1 } : {}),
          ...(p.executionRole ? { x: p.executionRole } : {}),
        };
        const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
        const sigB64 = createHmac("sha256", signingKey).update(payloadB64).digest("base64url");
        return `${TOKEN_V2_PREFIX}${payloadB64}.${sigB64}`;
      }
      const token = `thm_git_${randomBytes(24).toString("base64url")}`;
      map.set(hashTok(token), {
        repoId: p.repoId,
        jobId: p.jobId,
        machineId: p.machineId,
        expiresAt,
        hidden: isHidden,
        ...(p.executionRole ? { executionRole: p.executionRole } : {}),
      });
      return token;
    },
    validate(token, repoId) {
      const ts = now();
      const targetHidden = isHiddenMirrorRepoId(repoId);
      if (token.startsWith(TOKEN_V2_PREFIX)) {
        const key = hashTok(token);
        const revExp = revoked.get(key);
        if (revExp !== undefined) {
          if (revExp <= ts) revoked.delete(key);
          else return false;
        }
        const payload = parseV2(token);
        if (!payload) return false;
        if (payload.e <= ts || payload.r !== repoId) return false;
        if (Boolean(payload.h === 1) !== targetHidden) return false;
        if (isJobFinished?.(payload.j)) return false;
        return true;
      }
      const key = hashTok(token);
      const entry = map.get(key);
      if (!entry) return false;
      if (entry.expiresAt <= ts) {
        map.delete(key);
        return false;
      }
      if (entry.repoId !== repoId) return false;
      if (entry.hidden !== targetHidden) return false;
      if (isJobFinished?.(entry.jobId)) {
        map.delete(key);
        return false;
      }
      return true;
    },
    validateForJob(token, jobId) {
      const ts = now();
      if (token.startsWith(TOKEN_V2_PREFIX)) {
        const key = hashTok(token);
        const revExp = revoked.get(key);
        if (revExp !== undefined) {
          if (revExp <= ts) revoked.delete(key);
          else return null;
        }
        const payload = parseV2(token);
        if (!payload) return null;
        if (payload.e <= ts || payload.j !== jobId) return null;
        if (isJobFinished?.(payload.j)) return null;
        return {
          jobId: payload.j,
          machineId: payload.m,
          repoId: payload.r,
          hidden: payload.h === 1,
          ...(payload.x ? { executionRole: payload.x } : {}),
        };
      }
      const key = hashTok(token);
      const entry = map.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= ts) {
        map.delete(key);
        return null;
      }
      if (entry.jobId !== jobId) return null;
      if (isJobFinished?.(entry.jobId)) {
        map.delete(key);
        return null;
      }
      return {
        jobId: entry.jobId,
        machineId: entry.machineId,
        repoId: entry.repoId,
        hidden: entry.hidden,
        ...(entry.executionRole ? { executionRole: entry.executionRole } : {}),
      };
    },
    revoke(token) {
      const key = hashTok(token);
      map.delete(key);
      if (token.startsWith(TOKEN_V2_PREFIX)) {
        const ts = now();
        const parsed = parseV2(token);
        const exp = parsed ? Math.max(parsed.e, ts + 1_000) : ts + ttl;
        revoked.set(key, exp);
        if (revoked.size > 512) pruneRevoked(ts);
      }
    },
  };
}

function extractRunnerToken(req: IncomingMessage): string | null {
  const raw = Array.isArray(req.headers.authorization)
    ? req.headers.authorization[0]
    : req.headers.authorization;
  const auth = raw?.trim();
  if (!auth) return null;
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim() || null;
  if (!/^Basic\s+/i.test(auth)) return null;
  const dec = Buffer.from(auth.replace(/^Basic\s+/i, "").trim(), "base64").toString("utf8");
  const idx = dec.indexOf(":");
  return idx < 0 ? null : dec.slice(idx + 1) || null;
}

function extractRunGitToken(req: IncomingMessage): string | null {
  const raw = Array.isArray(req.headers.authorization)
    ? req.headers.authorization[0]
    : req.headers.authorization;
  const auth = raw?.trim();
  if (!auth) return null;
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim() || null;
  if (!/^Basic\s+/i.test(auth)) return null;
  const dec = Buffer.from(auth.replace(/^Basic\s+/i, "").trim(), "base64").toString("utf8");
  const idx = dec.indexOf(":");
  if (idx < 0) return null;
  const user = dec.slice(0, idx);
  const pass = dec.slice(idx + 1);
  if (pass.startsWith("thm_tok_")) return pass;
  if (user.startsWith("thm_tok_")) return user;
  return pass || user || null;
}

function hasSessionCookie(req: IncomingMessage): boolean {
  const raw = Array.isArray(req.headers.cookie)
    ? req.headers.cookie.join("; ")
    : req.headers.cookie;
  if (!raw) return false;
  return Boolean(parseCookies(raw)[SESSION_COOKIE_NAME]);
}

function parseGrantRow(row: Record<string, unknown>): PolicyGrant {
  const raw = typeof row.grant_json === "string" ? JSON.parse(row.grant_json) : row.grant_json;
  const g = raw as PolicyGrant;
  return { ...g, revoked: g.revoked === true || row.revoked_at !== null };
}

function buildGitEnv(req: IncomingMessage, forceV1 = false): NodeJS.ProcessEnv {
  const { GIT_PROTOCOL: _dropInheritedProto, ...baseEnv } = process.env;
  const proto = sanitizeGitProtocolHeader(req.headers["git-protocol"]);
  if (!proto) return baseEnv;
  const effectiveProto = forceV1 && proto === "version=2" ? "version=1" : proto;
  return { ...baseEnv, GIT_PROTOCOL: effectiveProto };
}

function fail(res: ServerResponse, status: number, msg: string, challenge = false): true {
  const hdrs: Record<string, string> = { "content-type": "text/plain; charset=utf-8" };
  if (challenge) hdrs["www-authenticate"] = 'Basic realm="Thermite Git"';
  res.writeHead(status, hdrs);
  res.end(msg);
  return true;
}

export function createGitHttpHandler(
  opts: GitHttpHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  const baseDir = resolve(opts.reposDir);
  const basePrefix = baseDir.endsWith(sep) ? baseDir : `${baseDir}${sep}`;
  const runsDir = resolve(baseDir, "runs");
  const runsPrefix = runsDir.endsWith(sep) ? runsDir : `${runsDir}${sep}`;
  const now = opts.now ?? Date.now;

  const authenticateGrant = async (
    token: string,
    nowMs: number,
  ): Promise<ResolvedGrantToken | null> => {
    if (opts.authenticateGrantToken) {
      return await opts.authenticateGrantToken(token, nowMs);
    }
    if (!opts.sql) return null;
    const [row] = await opts.sql<Record<string, unknown>>`
      SELECT id, grant_json, revoked_at FROM thermite_grants WHERE token_hash = ${sha256Hex(token)}
    `;
    if (!row) return null;
    const active = isGrantActive(parseGrantRow(row), nowMs);
    if (!active.ok) return null;
    return { principalId: `token:${active.grant.id}`, grant: active.grant };
  };

  const writeAudit = async (entry: GitCloneAuditEntry): Promise<void> => {
    if (opts.onAudit) {
      await opts.onAudit(entry);
      return;
    }
    if (!opts.sql) return;
    await opts.sql`
      INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok,error_code,scope)
      VALUES (
        ${new Date(entry.at).toISOString()},
        ${entry.action},
        ${entry.capability},
        ${entry.principalId},
        ${entry.principalKind},
        ${entry.grantId},
        ${entry.ok},
        ${entry.errorCode ?? null},
        ${JSON.stringify(entry.scope)}::jsonb
      )
    `;
  };

  const isDirectory = (target: string) =>
    stat(target).then(
      (i) => i.isDirectory(),
      () => false,
    );

  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!url.pathname.startsWith("/git/")) return false;

    // First line: internal run_worker / run_advisor callers are unconditionally denied (403).
    try {
      assertNotInternalCaller(req);
    } catch {
      return fail(res, 403, "Internal callers blocked.");
    }

    const runMatch = RUN_GIT_ROUTE_RE.exec(url.pathname);
    if (runMatch) {
      let runId: string;
      try {
        runId = decodeURIComponent(runMatch[1] ?? "");
      } catch {
        return fail(res, 400, "Invalid run identifier");
      }
      const endpoint = runMatch[2] ?? "";
      if (!REPO_ID_RE.test(runId) || runId === "." || runId.includes("..")) {
        return fail(res, 403, "Invalid run identifier");
      }
      const service = url.searchParams.get("service");
      if (endpoint === "git-receive-pack" || service === "git-receive-pack") {
        return fail(res, 403, "Push over git-receive-pack is disabled");
      }

      const rawAuth = Array.isArray(req.headers.authorization)
        ? req.headers.authorization[0]
        : req.headers.authorization;
      if (!rawAuth?.trim()) {
        if (hasSessionCookie(req)) {
          return fail(
            res,
            403,
            "Session cookie authentication is forbidden for Git HTTP; use an API grant token.",
          );
        }
        return fail(res, 401, "Authentication required", true);
      }

      const token = extractRunGitToken(req);
      if (!token) return fail(res, 401, "Authentication required", true);
      if (token.startsWith("thm_git_")) {
        return fail(res, 403, "Runner job tokens cannot be used on /git/runs/:runId.git");
      }
      if (token.startsWith("thm_sess_")) {
        return fail(res, 403, "Session tokens cannot be used on /git/runs/:runId.git");
      }
      if (!token.startsWith("thm_tok_")) {
        return fail(res, 403, "Invalid Git API token");
      }
      if (!opts.authenticateGrantToken && !opts.sql) {
        return fail(res, 403, "Run Git HTTP authentication is not configured");
      }

      const nowMs = now();
      const resolved = await authenticateGrant(token, nowMs);
      if (!resolved) {
        return fail(res, 401, "Invalid, expired, or revoked API token", true);
      }

      const runMeta = opts.resolveRun ? await opts.resolveRun(runId) : null;
      const campaignId = runMeta?.campaignId;
      const decision = evaluatePolicy(
        resolved.grant,
        {
          capability: "runs:read",
          principalId: resolved.principalId,
          runId,
          ...(campaignId ? { campaignId } : {}),
        },
        nowMs,
      );

      // Evaluate PolicyGrant and record thermite_audit BEFORE stat(repoPath) to avoid 404/403 oracles.
      await writeAudit({
        at: nowMs,
        action: "git.clone",
        capability: "runs:read",
        principalId: resolved.principalId,
        principalKind: resolved.grant.principalKind,
        grantId: resolved.grant.id,
        ok: decision.ok,
        errorCode: decision.ok ? null : decision.code,
        scope: { runId, ...(campaignId ? { campaignId } : {}), endpoint },
      });

      if (!decision.ok) {
        return fail(
          res,
          decision.code === "UNAUTHORIZED" ? 401 : 403,
          decision.reason,
          decision.code === "UNAUTHORIZED",
        );
      }

      // Prefer dedicated per-run bare repo at repos/runs/<runId>.git, then explicit path / shared mirror.
      let repoPath: string | null = null;
      let isPerRunRepo = false;
      const perRunPath = resolve(runsDir, `${runId}.git`);
      if (perRunPath.startsWith(runsPrefix) && (await isDirectory(perRunPath))) {
        repoPath = perRunPath;
        isPerRunRepo = true;
      } else if (runMeta?.bareRepoPath) {
        const candidate = resolve(runMeta.bareRepoPath);
        if (candidate.startsWith(basePrefix) && (await isDirectory(candidate))) {
          repoPath = candidate;
          isPerRunRepo = candidate.startsWith(runsPrefix);
        }
      } else if (
        runMeta?.repoId &&
        REPO_ID_RE.test(runMeta.repoId) &&
        runMeta.repoId !== "." &&
        !runMeta.repoId.includes("..") &&
        !isHiddenMirrorRepoId(runMeta.repoId)
      ) {
        const sharedPath = resolve(baseDir, `${runMeta.repoId}.git`);
        if (sharedPath.startsWith(basePrefix) && (await isDirectory(sharedPath))) {
          repoPath = sharedPath;
        }
      }

      if (!repoPath) return fail(res, 404, "Repository not found");

      // On shared mirrors, downgrade protocol v2 -> v1 so git upload-pack strictly enforces
      // allowAnySHA1InWant=false / allowTipSHA1InWant=false against cross-run hidden commits.
      const env = buildGitEnv(req, !isPerRunRepo);
      const uploadArgs = buildRunUploadPackArgs(runId, campaignId);
      if (endpoint === "info/refs" && req.method === "GET") {
        if (service !== "git-upload-pack") {
          return fail(res, 400, "Only git-upload-pack is supported");
        }
        await runUploadPack(
          [...uploadArgs, "--advertise-refs", repoPath],
          env,
          req,
          res,
          "application/x-git-upload-pack-advertisement",
          UPLOAD_PACK_HEADER,
        );
        return true;
      }
      if (endpoint === "git-upload-pack" && req.method === "POST") {
        await runUploadPack(
          [...uploadArgs, repoPath],
          env,
          req,
          res,
          "application/x-git-upload-pack-result",
        );
        return true;
      }
      return fail(res, 405, "Method not allowed");
    }

    const match = GIT_ROUTE_RE.exec(url.pathname);
    if (!match) return fail(res, 403, "Forbidden git path");

    let repoId: string;
    try {
      repoId = decodeURIComponent(match[1] ?? "");
    } catch {
      return fail(res, 400, "Invalid repository identifier");
    }
    const endpoint = match[2] ?? "";
    if (!REPO_ID_RE.test(repoId) || repoId === "." || repoId.includes("..")) {
      return fail(res, 403, "Invalid repository identifier");
    }
    const service = url.searchParams.get("service");
    if (endpoint === "git-receive-pack" || service === "git-receive-pack") {
      return fail(res, 403, "Push over git-receive-pack is disabled");
    }
    const token = extractRunnerToken(req);
    if (!token) {
      if (hasSessionCookie(req)) {
        return fail(res, 403, "Session cookie authentication is forbidden for Git HTTP");
      }
      return fail(res, 401, "Authentication required", true);
    }
    // Keep /git/:repoId.git/* strictly for short-lived runner job tokens (reject API/session tokens).
    if (token.startsWith("thm_tok_") || token.startsWith("thm_sess_")) {
      return fail(res, 403, "API tokens must use /git/runs/:runId.git");
    }
    if (!(await opts.validateToken(token, repoId)))
      return fail(res, 403, "Invalid or expired token");

    let repoPath = resolve(baseDir, `${repoId}.git`);
    if (!repoPath.startsWith(basePrefix)) return fail(res, 403, "Repository path escapes root");
    let isDir = await isDirectory(repoPath);
    if (!isDir && !isHiddenMirrorRepoId(repoId)) {
      const perRunFallback = resolve(runsDir, `${repoId}.git`);
      if (perRunFallback.startsWith(runsPrefix) && (await isDirectory(perRunFallback))) {
        repoPath = perRunFallback;
        isDir = true;
      }
    }
    if (!isDir) return fail(res, 404, "Repository not found");

    const env = buildGitEnv(req);
    if (endpoint === "info/refs" && req.method === "GET") {
      if (service !== "git-upload-pack") return fail(res, 400, "Only git-upload-pack is supported");
      await runUploadPack(
        [...UPLOAD_ARGS, "--advertise-refs", repoPath],
        env,
        req,
        res,
        "application/x-git-upload-pack-advertisement",
        UPLOAD_PACK_HEADER,
      );
      return true;
    }
    if (endpoint === "git-upload-pack" && req.method === "POST") {
      await runUploadPack(
        [...UPLOAD_ARGS, repoPath],
        env,
        req,
        res,
        "application/x-git-upload-pack-result",
      );
      return true;
    }
    return fail(res, 405, "Method not allowed");
  };
}

async function runUploadPack(
  args: string[],
  env: NodeJS.ProcessEnv,
  req: IncomingMessage,
  res: ServerResponse,
  contentType: string,
  preamble?: string,
): Promise<void> {
  const child = spawn("git", args, { env, stdio: ["pipe", "pipe", "ignore"] });
  const abort = () => {
    if (!child.killed) child.kill("SIGTERM");
  };
  res.once("close", abort);
  const exitDone = new Promise<number | null>((ok) => {
    child.once("error", () => ok(null));
    child.once("close", (code) => ok(code));
  });
  res.writeHead(200, { "content-type": contentType, "cache-control": "no-cache" });
  if (preamble) res.write(preamble);
  const onErr = () => {
    abort();
    if (!res.writableEnded) res.destroy();
  };
  const feedIn = preamble
    ? Promise.resolve().then(() => child.stdin.end())
    : (req.headers["content-encoding"] === "gzip"
        ? pipeline(req, createGunzip(), child.stdin)
        : pipeline(req, child.stdin)
      ).catch(onErr);
  await Promise.all([feedIn, pipeline(child.stdout, res).catch(onErr), exitDone]);
  res.off("close", abort);
}
