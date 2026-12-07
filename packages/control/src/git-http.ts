import { spawn } from "node:child_process";
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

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
}>;
export type JobTokenStore = {
  issue(params: JobTokenIssueParams): string;
  validate(token: string, repoId: string): boolean;
  revoke(token: string): void;
};
export type JobTokenStoreOptions = Readonly<{
  now?: () => number;
  defaultTtlMs?: number;
  signingKey?: Buffer | Uint8Array;
  isJobFinished?: (jobId: string) => boolean;
}>;
export type GitHttpHandlerOptions = Readonly<{
  reposDir: string;
  validateToken: (token: string, repoId: string) => boolean | Promise<boolean>;
}>;

const REPO_ID_RE = /^[a-zA-Z0-9._-]+$/;
const GIT_ROUTE_RE = /^\/git\/([^/]+)\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/;
const UPLOAD_PACK_HEADER = "001e# service=git-upload-pack\n0000";
const UPLOAD_ARGS = [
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
};

export function createJobTokenStore(opts?: JobTokenStoreOptions): JobTokenStore {
  const now = opts?.now ?? (() => Date.now());
  const ttl = opts?.defaultTtlMs ?? 15 * 60_000;
  const signingKey = opts?.signingKey ? Buffer.from(opts.signingKey) : null;
  const isJobFinished = opts?.isJobFinished;
  const map = new Map<
    string,
    { repoId: string; jobId: string; expiresAt: number; hidden: boolean }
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
        };
        const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
        const sigB64 = createHmac("sha256", signingKey).update(payloadB64).digest("base64url");
        return `${TOKEN_V2_PREFIX}${payloadB64}.${sigB64}`;
      }
      const token = `thm_git_${randomBytes(24).toString("base64url")}`;
      map.set(hashTok(token), { repoId: p.repoId, jobId: p.jobId, expiresAt, hidden: isHidden });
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

function extractToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (!auth) return null;
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim() || null;
  if (!auth.startsWith("Basic ")) return null;
  const dec = Buffer.from(auth.slice(6).trim(), "base64").toString("utf8");
  const idx = dec.indexOf(":");
  return idx < 0 ? null : dec.slice(idx + 1) || null;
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

  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!url.pathname.startsWith("/git/")) return false;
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
    const token = extractToken(req);
    if (!token) return fail(res, 401, "Authentication required", true);
    if (!(await opts.validateToken(token, repoId)))
      return fail(res, 403, "Invalid or expired token");

    const repoPath = resolve(baseDir, `${repoId}.git`);
    if (!repoPath.startsWith(basePrefix)) return fail(res, 403, "Repository path escapes root");
    const isDir = await stat(repoPath).then(
      (i) => i.isDirectory(),
      () => false,
    );
    if (!isDir) return fail(res, 404, "Repository not found");

    const proto = req.headers["git-protocol"];
    const env = { ...process.env, ...(typeof proto === "string" ? { GIT_PROTOCOL: proto } : {}) };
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
