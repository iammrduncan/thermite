import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

export type JobTokenIssueParams = Readonly<{
  jobId: string;
  machineId: string;
  repoId: string;
  ttlMs?: number;
}>;
export type JobTokenStore = {
  issue(params: JobTokenIssueParams): string;
  validate(token: string, repoId: string): boolean;
  revoke(token: string): void;
};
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
const hashTok = (t: string) => createHash("sha256").update(t).digest("hex");

export function createJobTokenStore(opts?: {
  now?: () => number;
  defaultTtlMs?: number;
}): JobTokenStore {
  const now = opts?.now ?? (() => Date.now());
  const ttl = opts?.defaultTtlMs ?? 15 * 60_000;
  const map = new Map<string, { repoId: string; expiresAt: number }>();
  return {
    issue(p) {
      const token = `thm_git_${randomBytes(24).toString("base64url")}`;
      map.set(hashTok(token), { repoId: p.repoId, expiresAt: now() + (p.ttlMs ?? ttl) });
      return token;
    },
    validate(token, repoId) {
      const key = hashTok(token);
      const entry = map.get(key);
      if (!entry) return false;
      if (entry.expiresAt <= now()) {
        map.delete(key);
        return false;
      }
      return entry.repoId === repoId;
    },
    revoke(token) {
      map.delete(hashTok(token));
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
