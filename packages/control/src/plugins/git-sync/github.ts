import { ThermiteError } from "@thermite/core/errors";

type R<T> = Readonly<T>;
type Pr1 = { remoteUrl: string; head: string; base: string; title: string; body: string };
export type GitHubRepoSlug = R<{ owner: string; repo: string }>;
export type GitHubPrSyncInput = R<
  Pr1 & {
    token: string;
    apiBase?: string;
    fetch?: typeof fetch;
    signal?: AbortSignal;
    timeoutMs?: number;
  }
>;
export type GitHubPrSyncResult = R<{ prNumber: number; prUrl: string; created: boolean }>;

type PrJson = { number?: unknown; html_url?: unknown; message?: unknown };
const SLUG_RE = /^[A-Za-z0-9._-]+$/;
const SCP_RE = /^git@github\.com:([^/\s?#]+)\/([^/\s?#]+?)\/?$/i;
const valE = (m: string) => new ThermiteError("VALIDATION_ERROR", m);
const intE = (m: string) => new ThermiteError("INTERNAL", m);
const stripHeads = (b: string) => b.trim().replace(/^refs\/heads\//, "");
const tryUrl = (raw: string) => {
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

function validSlug(owner: string, rawRepo: string): GitHubRepoSlug | null {
  const repo = rawRepo.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;
  const bad = !owner || !repo || owner === "." || owner === ".." || repo === "." || repo === "..";
  return !bad && SLUG_RE.test(owner) && SLUG_RE.test(repo) ? { owner, repo } : null;
}

export function parseGitHubRepoSlug(remoteUrl: string): GitHubRepoSlug | null {
  const s = remoteUrl.trim();
  const scp = SCP_RE.exec(s);
  if (scp?.[1] && scp[2]) return validSlug(scp[1], scp[2]);
  const url = tryUrl(s);
  if (!url || !/^(?:https|ssh):$/.test(url.protocol) || url.hostname.toLowerCase() !== "github.com")
    return null;
  const parts = url.pathname.replace(/^\/+|\/+$/g, "").split("/");
  return parts.length === 2 && parts[0] && parts[1] ? validSlug(parts[0], parts[1]) : null;
}

function scrub(text: string, token: string): string {
  const base = text.replace(/:\/\/[^/@\s]+@/g, "://***@");
  if (!token) return base;
  const enc = encodeURIComponent(token);
  const a = base.replaceAll(token, "[redacted]");
  return enc !== token ? a.replaceAll(enc, "[redacted]") : a;
}

function parsePr(raw: unknown): { prNumber: number; prUrl: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const { number: n, html_url: u } = raw as PrJson;
  return typeof n === "number" && Number.isInteger(n) && typeof u === "string"
    ? { prNumber: n, prUrl: u }
    : null;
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

async function ghReq(
  fetchFn: typeof fetch,
  method: "GET" | "POST" | "PATCH",
  url: string,
  token: string,
  payload?: Record<string, string>,
  reqOpts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<unknown> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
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
      ...(body ? { body } : {}),
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    throw intE(
      `GitHub API ${method} request failed: ${scrub(err instanceof Error ? err.message : String(err), token)}`,
    );
  }
  const rawText = await res.text().catch(() => "");
  const parsed = tryJson(rawText);
  if (!res.ok) {
    const apiMsg =
      parsed && typeof parsed === "object" && typeof (parsed as PrJson).message === "string"
        ? String((parsed as PrJson).message)
        : rawText.slice(0, 200);
    const detail = scrub(apiMsg || res.statusText || "HTTP error", token);
    throw intE(`GitHub API ${method} failed (${res.status}): ${detail}`);
  }
  return parsed;
}

export async function syncGitHubPullRequest(input: GitHubPrSyncInput): Promise<GitHubPrSyncResult> {
  const token = input.token.trim();
  if (!token) throw valE("Missing GitHub token");
  const slug = parseGitHubRepoSlug(input.remoteUrl);
  if (!slug) throw valE("Remote URL is not a GitHub repository");
  const [head, base, title] = [stripHeads(input.head), stripHeads(input.base), input.title.trim()];
  if (!head || !base || !title) throw valE("PR head, base, and title are required");
  const apiBase = (input.apiBase ?? "https://api.github.com").trim().replace(/\/+$/, "");
  const baseUrl = tryUrl(apiBase);
  if (!baseUrl || !/^https?:$/.test(baseUrl.protocol)) throw valE("Invalid GitHub API base URL");
  const fetchFn = input.fetch ?? fetch;
  const pulls = `${apiBase}/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}/pulls`;
  const q = new URLSearchParams({ head: `${slug.owner}:${head}`, base, state: "open" });
  const reqOpts = {
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  };
  const list = await ghReq(fetchFn, "GET", `${pulls}?${q.toString()}`, token, undefined, reqOpts);
  const existing = Array.isArray(list) ? list.map(parsePr).find((p) => p !== null) : null;
  const method = existing ? "PATCH" : "POST";
  const target = existing ? `${pulls}/${existing.prNumber}` : pulls;
  const payload: Record<string, string> = existing
    ? { title, body: input.body }
    : { title, body: input.body, head, base };
  const pr = parsePr(await ghReq(fetchFn, method, target, token, payload, reqOpts));
  if (!pr) throw intE(`Unexpected GitHub PR ${existing ? "update" : "create"} response`);
  return { ...pr, created: !existing };
}
