import { ThermiteError } from "@thermite/core/errors";
import { scrubStrings } from "./pull.ts";

type R<T> = Readonly<T>;
type Pr1 = { remoteUrl: string; head: string; base: string; title: string; body: string };
export type GiteaRepoSlug = R<{ origin: string; host: string; owner: string; repo: string }>;
export type GiteaPrSyncInput = R<
  Pr1 & {
    token: string;
    apiBase?: string;
    allowedHosts?: readonly string[];
    fetch?: typeof fetch;
    signal?: AbortSignal;
    timeoutMs?: number;
  }
>;
export type GiteaPrSyncResult = R<{ prUrl: string; number: number; created: boolean }>;

type RepoRef = { full_name?: unknown; name?: unknown; owner?: unknown };
type PrBranch = { ref?: unknown; repo?: unknown };
type PrJson = {
  number?: unknown;
  html_url?: unknown;
  head?: PrBranch;
  base?: PrBranch;
  message?: unknown;
};

const SLUG_RE = /^[A-Za-z0-9._-]+$/;
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const SCP_RE = /^[^@\s/:]+@([^@\s/:]+):([^?\s#]+)$/;
const PAGE_LIMIT = 50;
const MAX_PAGES = 20;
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
const isValidApiBase = (u: URL | null) => {
  if (!u || u.username || u.password || u.search || u.hash) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && isLoopback(u.hostname.toLowerCase());
};

function parseOwnerRepo(rawPath: string): { owner: string; repo: string } | null {
  if (/(?:^|\/)\.\.?(?:\/|$)|\\|\/\//.test(rawPath)) return null;
  const segs = rawPath.replace(/^\/+|\/+$/g, "").split("/");
  if (segs.length !== 2 || !segs[0] || !segs[1]) return null;
  const owner = segs[0];
  const repo = segs[1].endsWith(".git") ? segs[1].slice(0, -4) : segs[1];
  const bad = !owner || !repo || owner === "." || owner === ".." || repo === "." || repo === "..";
  return !bad && SLUG_RE.test(owner) && SLUG_RE.test(repo) ? { owner, repo } : null;
}

export function parseGiteaRepoSlug(
  remoteUrl: string,
  allowedHosts?: readonly string[],
): GiteaRepoSlug | null {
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
      if (u.password || (u.username && !SLUG_RE.test(u.username))) return null;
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
  const pair = parseOwnerRepo(rawPath);
  return pair ? { origin, host, owner: pair.owner, repo: pair.repo } : null;
}

function parsePr(raw: unknown) {
  if (!raw || typeof raw !== "object") return null;
  const { number: n, html_url: u } = raw as PrJson;
  const ok = typeof n === "number" && Number.isInteger(n) && n > 0;
  return ok && typeof u === "string" && /^https?:\/\//i.test(u) ? { prUrl: u, number: n } : null;
}

function matchesRepo(rawRepo: unknown, slug: GiteaRepoSlug): boolean {
  if (!rawRepo || typeof rawRepo !== "object") return false;
  const { full_name: fullName, name, owner } = rawRepo as RepoRef;
  const want = `${slug.owner}/${slug.repo}`.toLowerCase();
  if (typeof fullName === "string") return fullName.trim().toLowerCase() === want;
  if (typeof name !== "string" || !owner || typeof owner !== "object") return false;
  const o = owner as { login?: unknown; username?: unknown };
  const ownerName =
    typeof o.login === "string" ? o.login : typeof o.username === "string" ? o.username : "";
  return (
    ownerName.trim().toLowerCase() === slug.owner.toLowerCase() &&
    name.trim().toLowerCase() === slug.repo.toLowerCase()
  );
}

function matchesBranches(raw: unknown, head: string, base: string, slug: GiteaRepoSlug): boolean {
  if (!raw || typeof raw !== "object") return false;
  const { head: hObj, base: bObj } = raw as PrJson;
  if (!hObj || typeof hObj !== "object" || !bObj || typeof bObj !== "object") return false;
  if (typeof hObj.ref !== "string" || stripHeads(hObj.ref) !== head) return false;
  if (typeof bObj.ref !== "string" || stripHeads(bObj.ref) !== base) return false;
  if (!matchesRepo(hObj.repo, slug)) return false;
  if (bObj.repo !== undefined && !matchesRepo(bObj.repo, slug)) return false;
  return true;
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

async function gtReq(
  fetchFn: typeof fetch,
  method: "GET" | "POST" | "PATCH",
  url: string,
  token: string,
  payload?: Record<string, string>,
  reqOpts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<unknown> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `token ${token}`,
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
    throw intE(`Gitea API ${method} request failed: ${scrubStrings(msg, [token])}`);
  }
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => {});
    throw intE(`Gitea API ${method} rejected redirect (${res.status})`);
  }
  const rawText = await res.text().catch(() => "");
  const parsed = tryJson(rawText);
  if (!res.ok) {
    const apiMsg =
      parsed && typeof parsed === "object" && typeof (parsed as PrJson).message === "string"
        ? String((parsed as PrJson).message)
        : rawText;
    const detail = scrubStrings(apiMsg || res.statusText || "HTTP error", [token]).slice(0, 200);
    throw intE(`Gitea API ${method} failed (${res.status}): ${detail}`);
  }
  return parsed;
}

export async function syncGiteaPullRequest(opts: GiteaPrSyncInput): Promise<GiteaPrSyncResult> {
  const token = opts.token.trim();
  if (!token) throw valE("Missing Gitea token");
  const slug = parseGiteaRepoSlug(opts.remoteUrl, opts.allowedHosts);
  if (!slug) throw valE("Remote URL is not a valid Gitea/Forgejo repository");
  const [head, base, title] = [stripHeads(opts.head), stripHeads(opts.base), opts.title.trim()];
  if (!head || !base || !title) throw valE("PR head, base, and title are required");
  const apiBase = (opts.apiBase?.trim() || `${slug.origin}/api/v1`).replace(/\/+$/, "");
  if (!isValidApiBase(tryUrl(apiBase))) throw valE("Invalid Gitea API base URL");
  const fetchFn = opts.fetch ?? fetch;
  const pullsUrl = `${apiBase}/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}/pulls`;
  const reqOpts = {
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  };
  let existing: { prUrl: string; number: number } | null = null;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = `${pullsUrl}?state=open&limit=${PAGE_LIMIT}&page=${page}`;
    const list = await gtReq(fetchFn, "GET", url, token, undefined, reqOpts);
    if (!Array.isArray(list) || list.length === 0) break;
    const match = list.find(
      (item) => matchesBranches(item, head, base, slug) && parsePr(item) !== null,
    );
    if (match) {
      existing = parsePr(match);
      break;
    }
    if (list.length < PAGE_LIMIT) break;
  }
  const method = existing ? "PATCH" : "POST";
  const target = existing ? `${pullsUrl}/${existing.number}` : pullsUrl;
  const payload: Record<string, string> = existing
    ? { title, body: opts.body }
    : { head, base, title, body: opts.body };
  const pr = parsePr(await gtReq(fetchFn, method, target, token, payload, reqOpts));
  if (!pr) throw intE(`Unexpected Gitea PR ${existing ? "update" : "create"} response`);
  return { prUrl: pr.prUrl, number: pr.number, created: !existing };
}
