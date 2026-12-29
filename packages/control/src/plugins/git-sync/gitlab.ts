import { ThermiteError } from "@thermite/core/errors";
import { scrubStrings } from "./pull.ts";

type R<T> = Readonly<T>;
type Mr1 = { remoteUrl: string; head: string; base: string; title: string; body: string };
export type GitLabRepoPath = R<{
  origin: string;
  host: string;
  projectPath: string;
  encodedProjectPath: string;
}>;
export type GitLabMrSyncInput = R<
  Mr1 & {
    token: string;
    apiBase?: string;
    allowedHosts?: readonly string[];
    fetch?: typeof fetch;
    signal?: AbortSignal;
    timeoutMs?: number;
  }
>;
export type GitLabMrSyncResult = R<{ prUrl: string; number: number; created: boolean }>;

type MrJson = {
  iid?: unknown;
  web_url?: unknown;
  source_branch?: unknown;
  target_branch?: unknown;
  message?: unknown;
  error?: unknown;
};

const SEG_RE = /^[A-Za-z0-9._-]+$/;
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const SCP_RE = /^[^@\s/:]+@([^@\s/:]+):([^?\s#]+)$/;
const PRIVATE_HDR_RE = /PRIVATE-TOKEN:\s*\S+/gi;
const valE = (m: string) => new ThermiteError("VALIDATION_ERROR", m);
const intE = (m: string) => new ThermiteError("INTERNAL", m);
const stripHeads = (b: string) => b.trim().replace(/^refs\/heads\//, "");
const isLoopback = (h: string) =>
  h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
const tryUrl = (raw: string): URL | null => {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
};
const tryJson = (text: string): unknown => {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
};
const scrubGl = (text: string, token: string) =>
  scrubStrings(text.replace(PRIVATE_HDR_RE, "PRIVATE-TOKEN: [redacted]"), [token]);
const isValidApiBase = (u: URL | null) => {
  if (!u || u.username || u.password || u.search || u.hash) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && isLoopback(u.hostname.toLowerCase());
};

function parseProjectPath(rawPath: string): string | null {
  if (/(?:^|\/)\.\.?(?:\/|$)|\\|\/\//.test(rawPath)) return null;
  const segs = rawPath.replace(/^\/+|\/+$/g, "").split("/");
  if (segs.length < 2) return null;
  const last = segs[segs.length - 1] ?? "";
  const parts = [...segs.slice(0, -1), last.endsWith(".git") ? last.slice(0, -4) : last];
  return parts.every((p) => p && p !== "." && p !== ".." && SEG_RE.test(p))
    ? parts.join("/")
    : null;
}

export function parseGitLabRepoPath(
  remoteUrl: string,
  allowedHosts?: readonly string[],
): GitLabRepoPath | null {
  const s = remoteUrl.trim();
  if (!s || s.includes("\\")) return null;
  let [origin, host, rawPath] = ["", "", ""];
  if (s.includes("://")) {
    const u = tryUrl(s);
    if (!u || u.search || u.hash || !u.hostname) return null;
    host = u.hostname.toLowerCase();
    if (u.protocol === "https:") {
      if (u.username || u.password) return null;
      origin = u.origin;
    } else if (u.protocol === "ssh:") {
      if (u.password || (u.username && !SEG_RE.test(u.username))) return null;
      origin = `https://${host}`;
    } else {
      return null;
    }
    const after = s.slice(s.indexOf("://") + 3);
    const idx = after.indexOf("/");
    const rawSeg = idx >= 0 ? after.slice(idx) : "";
    if (/(?:^|\/)\.\.?(?:\/|$)/.test(rawSeg)) return null;
    rawPath = u.pathname;
  } else {
    const scp = SCP_RE.exec(s);
    if (!scp?.[1] || !scp[2]) return null;
    host = scp[1].toLowerCase();
    if (!HOST_RE.test(host) || host.includes("..")) return null;
    [origin, rawPath] = [`https://${host}`, scp[2]];
  }
  if (allowedHosts && !allowedHosts.some((h) => h.trim().toLowerCase() === host)) return null;
  const projectPath = parseProjectPath(rawPath);
  return projectPath
    ? { origin, host, projectPath, encodedProjectPath: encodeURIComponent(projectPath) }
    : null;
}

function parseMr(raw: unknown, match?: { head: string; base: string }) {
  if (!raw || typeof raw !== "object") return null;
  const { iid, web_url: url, source_branch: src, target_branch: tgt } = raw as MrJson;
  const ok = typeof iid === "number" && Number.isInteger(iid) && iid > 0;
  if (!ok || typeof url !== "string" || !/^https?:\/\//i.test(url)) return null;
  if (match) {
    if (typeof src !== "string" || stripHeads(src) !== match.head) return null;
    if (typeof tgt !== "string" || stripHeads(tgt) !== match.base) return null;
  }
  return { prUrl: url, number: iid };
}

function errorDetail(parsed: unknown, rawText: string, statusText: string, token: string): string {
  let detail = rawText || statusText || "HTTP error";
  if (parsed && typeof parsed === "object") {
    const { message: m, error: e } = parsed as MrJson;
    if (typeof m === "string" && m) detail = m;
    else if (m !== undefined && m !== null) detail = JSON.stringify(m);
    else if (typeof e === "string" && e) detail = e;
  }
  return scrubGl(detail, token).slice(0, 200);
}

const FORGE_TIMEOUT_MS = 15_000;

function composeForgeSignal(
  callerSignal?: AbortSignal,
  timeoutMs = FORGE_TIMEOUT_MS,
): AbortSignal | undefined {
  const timeoutSignal =
    typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined;
  if (callerSignal && timeoutSignal) {
    return typeof AbortSignal.any === "function"
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : callerSignal;
  }
  return callerSignal ?? timeoutSignal;
}

async function glReq(
  fetchFn: typeof fetch,
  method: "GET" | "POST" | "PUT",
  url: string,
  token: string,
  payload?: Record<string, string>,
  reqOpts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<unknown> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "PRIVATE-TOKEN": token,
    "User-Agent": "thermite-git-sync/1.0",
    ...(payload ? { "Content-Type": "application/json" } : {}),
  };
  let res: Response;
  try {
    const body = payload ? JSON.stringify(payload) : undefined;
    const signal = composeForgeSignal(reqOpts?.signal, reqOpts?.timeoutMs ?? FORGE_TIMEOUT_MS);
    res = await fetchFn(url, {
      method,
      headers,
      redirect: "manual",
      ...(body ? { body } : {}),
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw intE(`GitLab API ${method} request failed: ${scrubGl(msg, token)}`);
  }
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => {});
    throw intE(`GitLab API ${method} rejected redirect (${res.status})`);
  }
  const rawText = await res.text().catch(() => "");
  const parsed = tryJson(rawText);
  if (!res.ok) {
    const detail = errorDetail(parsed, rawText, res.statusText, token);
    throw intE(`GitLab API ${method} failed (${res.status}): ${detail}`);
  }
  return parsed;
}

export async function syncGitLabMergeRequest(opts: GitLabMrSyncInput): Promise<GitLabMrSyncResult> {
  const token = opts.token.trim();
  if (!token) throw valE("Missing GitLab token");
  const repo = parseGitLabRepoPath(opts.remoteUrl, opts.allowedHosts);
  if (!repo) throw valE("Remote URL is not a valid GitLab repository");
  const [head, base, title] = [stripHeads(opts.head), stripHeads(opts.base), opts.title.trim()];
  if (!head || !base || !title) throw valE("MR head, base, and title are required");
  const apiBase = (opts.apiBase?.trim() || `${repo.origin}/api/v4`).replace(/\/+$/, "");
  if (!isValidApiBase(tryUrl(apiBase))) throw valE("Invalid GitLab API base URL");
  const fetchFn = opts.fetch ?? fetch;
  const mrsUrl = `${apiBase}/projects/${repo.encodedProjectPath}/merge_requests`;
  const q = new URLSearchParams({ state: "opened", source_branch: head, target_branch: base });
  const reqOpts = {
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  };
  const list = await glReq(fetchFn, "GET", `${mrsUrl}?${q.toString()}`, token, undefined, reqOpts);
  const existing = Array.isArray(list)
    ? (list.map((item) => parseMr(item, { head, base })).find((m) => m !== null) ?? null)
    : null;
  const method = existing ? "PUT" : "POST";
  const target = existing ? `${mrsUrl}/${existing.number}` : mrsUrl;
  const payload: Record<string, string> = existing
    ? { title, description: opts.body }
    : { source_branch: head, target_branch: base, title, description: opts.body };
  const mr = parseMr(await glReq(fetchFn, method, target, token, payload, reqOpts));
  if (!mr) throw intE(`Unexpected GitLab MR ${existing ? "update" : "create"} response`);
  return { prUrl: mr.prUrl, number: mr.number, created: !existing };
}
