import { createHash } from "node:crypto";
import { ThermiteError } from "@thermite/core/errors";
import {
  assertSafeRelPath,
  assertSafeRemoteUrl,
  createSafeFetch,
  type ResolveHost,
  redactSecrets,
} from "./ssrf.ts";

export const HF_API_BASE = "https://huggingface.co";
export const HF_REPO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const COMMIT_SHA_RE = /^[a-f0-9]{40}$/;
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
export const MAX_TREE_FILES = 2_000;

export type ModelFormat =
  | "gguf"
  | "safetensors"
  | "mlx"
  | "tffp6"
  | "pickle_legacy"
  | "mixed"
  | "unknown";

export type ResolvedModelFile = Readonly<{
  path: string;
  sizeBytes: number;
  sha256: string | null;
  isLfs: boolean;
}>;

export type ResolvedModelMetadata = Readonly<{
  sourceKind: "huggingface" | "url";
  repoId?: string;
  sourceUrl?: string;
  revision?: string;
  commitSha?: string;
  gated: boolean;
  tokenConfigured: boolean;
  license?: string;
  format: ModelFormat;
  hasPickleWeights: boolean;
  totalBytes: number;
  manifestDigest: string;
  suggestedSlug: string;
  suggestedTarget: string;
  files: readonly ResolvedModelFile[];
}>;

export type HfClientOptions = Readonly<{
  fetch?: typeof fetch;
  resolveHost?: ResolveHost;
  apiBase?: string;
  allowHttp?: boolean;
}>;

const PICKLE_EXT_RE = /\.(?:bin|pt|pth|pkl|ckpt)$/i;
const SAFE_REV_RE = /^[A-Za-z0-9._/-]{1,128}$/;

export function parseHfSource(
  raw: string,
): Readonly<{ repoId: string; revision?: string; fileHint?: string }> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("hf:") || trimmed.startsWith("huggingface:")) {
    const rest = trimmed.replace(/^(?:hf|huggingface):/, "");
    const [repoPart = "", revPart] = rest.split("@", 2);
    if (!HF_REPO_ID_RE.test(repoPart)) return null;
    const revision = revPart?.trim() || undefined;
    return { repoId: repoPart, ...(revision ? { revision } : {}) };
  }

  if (
    trimmed.startsWith("https://huggingface.co/") ||
    trimmed.startsWith("http://huggingface.co/")
  ) {
    const parsed = URL.parse(trimmed);
    if (!parsed) return null;
    const segs = parsed.pathname.split("/").filter(Boolean);
    if (segs.length < 2) return null;
    const repoId = `${segs[0]}/${segs[1]}`;
    if (!HF_REPO_ID_RE.test(repoId)) return null;
    if ((segs[2] === "tree" || segs[2] === "blob" || segs[2] === "resolve") && segs[3]) {
      const revision = decodeURIComponent(segs[3]);
      const fileHint =
        segs.length > 4 ? segs.slice(4).map(decodeURIComponent).join("/") : undefined;
      return { repoId, revision, ...(fileHint ? { fileHint } : {}) };
    }
    return { repoId };
  }

  if (HF_REPO_ID_RE.test(trimmed)) {
    return { repoId: trimmed };
  }
  return null;
}

export function detectModelFormat(
  paths: readonly string[],
): Readonly<{ format: ModelFormat; hasPickleWeights: boolean }> {
  let hasGguf = false;
  let hasSafetensors = false;
  let hasTffp6 = false;
  let hasMlx = false;
  let hasPickleWeights = false;

  for (const p of paths) {
    const lower = p.toLowerCase();
    if (lower.endsWith(".gguf")) hasGguf = true;
    else if (lower.endsWith(".safetensors")) hasSafetensors = true;
    else if (lower.endsWith(".tffp6")) hasTffp6 = true;
    else if (lower.endsWith(".npz") || lower.includes("mlx")) hasMlx = true;
    if (PICKLE_EXT_RE.test(lower)) hasPickleWeights = true;
  }

  const modernCount = [hasGguf, hasSafetensors, hasTffp6, hasMlx].filter(Boolean).length;
  let format: ModelFormat = "unknown";
  if (modernCount > 1) format = "mixed";
  else if (hasGguf) format = "gguf";
  else if (hasSafetensors) format = "safetensors";
  else if (hasTffp6) format = "tffp6";
  else if (hasMlx) format = "mlx";
  else if (hasPickleWeights) format = "pickle_legacy";

  return { format, hasPickleWeights };
}

function matchSingleGlob(value: string, pattern: string): boolean {
  // Linear two-pointer glob matching supporting `*` and `?` with zero regex backtracking.
  const v = value.toLowerCase();
  const p = pattern.trim().toLowerCase();
  let vi = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (vi < v.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === v[vi])) {
      vi += 1;
      pi += 1;
    } else if (pi < p.length && p[pi] === "*") {
      starIdx = pi;
      matchIdx = vi;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      vi = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") pi += 1;
  return pi === p.length;
}

export function matchFileGlobs(relPath: string, globs?: readonly string[]): boolean {
  if (!globs || globs.length === 0) return true;
  const base = relPath.split("/").pop() ?? relPath;
  return globs.some((g) => matchSingleGlob(relPath, g) || matchSingleGlob(base, g));
}

export function computeManifestDigest(
  files: readonly { path: string; sizeBytes: number; sha256: string | null }[],
  revision?: string,
): string {
  const sorted = [...files]
    .map((f) => ({ path: f.path, sizeBytes: f.sizeBytes, sha256: f.sha256 ?? null }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const canonical = JSON.stringify({ v: 1, revision: revision ?? null, files: sorted });
  const hex = createHash("sha256").update(canonical).digest("hex");
  return `sha256:${hex}`;
}

export function slugifyModel(nameOrUrl: string, suffixHint?: string): string {
  const base = nameOrUrl
    .replace(/^https?:\/\//i, "")
    .replace(/^(?:hf|huggingface):/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  const extra = suffixHint
    ? suffixHint
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32)
    : "";
  const combined = [base || "model", extra].filter(Boolean).join("-");
  return `ml/${combined.slice(0, 118)}`;
}

function parseNextLink(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="next"/i.exec(part.trim());
    if (match?.[1]) return match[1];
  }
  return null;
}

type HfRepoApiPayload = {
  sha?: string;
  gated?: boolean | string;
  private?: boolean;
  cardData?: { license?: string | readonly string[] };
};

type HfTreeEntry = {
  type?: string;
  path?: string;
  size?: number;
  oid?: string;
  lfs?: { oid?: string; size?: number };
};

export async function resolveHfModel(
  input: Readonly<{
    repoId: string;
    revision?: string;
    files?: readonly string[];
    token?: string | null;
  }>,
  opts?: HfClientOptions,
): Promise<ResolvedModelMetadata> {
  const repoId = input.repoId.trim();
  if (!HF_REPO_ID_RE.test(repoId)) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid Hugging Face repoId "${repoId}".`);
  }
  const revision = input.revision?.trim() || "main";
  if (!SAFE_REV_RE.test(revision) || revision.includes("..")) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid Hugging Face revision "${revision}".`);
  }
  const apiBase = (opts?.apiBase ?? HF_API_BASE).replace(/\/+$/, "");
  const safeFetch = createSafeFetch({
    baseFetch: opts?.fetch,
    resolveHost: opts?.resolveHost,
    allowHttp: opts?.allowHttp,
  });
  const token = input.token?.trim() || null;
  const headers: Record<string, string> = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;

  const metaUrl = `${apiBase}/api/models/${repoId}/revision/${encodeURIComponent(revision)}`;
  const metaRes = await safeFetch(metaUrl, { method: "GET", headers });
  if (metaRes.status === 401 || metaRes.status === 403) {
    throw new ThermiteError(
      "UNAUTHORIZED",
      token
        ? `Hugging Face rejected access to "${repoId}" (HTTP ${metaRes.status}). Verify gated license acceptance and token read permissions.`
        : `Hugging Face repo "${repoId}" is gated or private (HTTP ${metaRes.status}). Configure an owner Hugging Face token in Setup > ML Models.`,
    );
  }
  if (metaRes.status === 404) {
    throw new ThermiteError(
      "NOT_FOUND",
      `Hugging Face repo "${repoId}" (revision "${revision}") not found.`,
    );
  }
  if (!metaRes.ok) {
    throw new ThermiteError(
      "INTERNAL",
      redactSecrets(`Hugging Face metadata request failed (HTTP ${metaRes.status}).`),
    );
  }
  const meta = (await metaRes.json()) as HfRepoApiPayload;
  const commitSha = typeof meta.sha === "string" ? meta.sha.trim().toLowerCase() : "";
  if (!COMMIT_SHA_RE.test(commitSha)) {
    throw new ThermiteError(
      "INTERNAL",
      `Hugging Face did not return a valid 40-char commit SHA for "${repoId}@${revision}".`,
    );
  }
  const gated = Boolean(meta.gated) || Boolean(meta.private);
  const rawLicense = meta.cardData?.license;
  const license = Array.isArray(rawLicense)
    ? rawLicense.filter((x): x is string => typeof x === "string").join(", ") || undefined
    : typeof rawLicense === "string"
      ? rawLicense.trim() || undefined
      : undefined;

  const files: ResolvedModelFile[] = [];
  let nextUrl: string | null = `${apiBase}/api/models/${repoId}/tree/${commitSha}?recursive=true`;
  let pages = 0;

  while (nextUrl && files.length < MAX_TREE_FILES && pages < 20) {
    pages += 1;
    const treeRes = await safeFetch(nextUrl, { method: "GET", headers });
    if (!treeRes.ok) {
      throw new ThermiteError(
        "INTERNAL",
        redactSecrets(`Hugging Face tree listing failed (HTTP ${treeRes.status}).`),
      );
    }
    const entries = (await treeRes.json()) as HfTreeEntry[];
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (entry.type !== "file" || typeof entry.path !== "string") continue;
        const safePath = assertSafeRelPath(entry.path);
        if (!matchFileGlobs(safePath, input.files)) continue;
        const isLfs = Boolean(entry.lfs?.oid);
        const lfsSha = entry.lfs?.oid?.trim().toLowerCase();
        const sha256 = lfsSha && SHA256_HEX_RE.test(lfsSha) ? lfsSha : null;
        const sizeBytes = Number(entry.lfs?.size ?? entry.size ?? 0);
        files.push({
          path: safePath,
          sizeBytes: Number.isFinite(sizeBytes) && sizeBytes >= 0 ? Math.trunc(sizeBytes) : 0,
          sha256,
          isLfs,
        });
        if (files.length >= MAX_TREE_FILES) break;
      }
    }
    nextUrl = parseNextLink(treeRes.headers.get("link"));
  }

  const { format, hasPickleWeights } = detectModelFormat(files.map((f) => f.path));
  const totalBytes = files.reduce((sum, f) => sum + f.sizeBytes, 0);
  const manifestDigest = computeManifestDigest(files, commitSha);
  const suggestedSlug = slugifyModel(repoId);
  const suggestedTarget = `/models/${suggestedSlug.replace(/^ml\//, "")}`;

  return {
    sourceKind: "huggingface",
    repoId,
    revision,
    commitSha,
    gated,
    tokenConfigured: Boolean(token),
    ...(license ? { license } : {}),
    format,
    hasPickleWeights,
    totalBytes,
    manifestDigest,
    suggestedSlug,
    suggestedTarget,
    files,
  };
}

export async function resolveDirectUrlModel(
  input: Readonly<{ url: string; expectedSha256?: string }>,
  opts?: HfClientOptions,
): Promise<ResolvedModelMetadata> {
  const { url } = await assertSafeRemoteUrl(input.url, {
    resolveHost: opts?.resolveHost,
    allowHttp: opts?.allowHttp,
  });
  const sha = input.expectedSha256?.trim().toLowerCase();
  if (sha !== undefined && !SHA256_HEX_RE.test(sha)) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "expectedSha256 must be a 64-char lowercase hex SHA-256.",
    );
  }
  const safeFetch = createSafeFetch({
    baseFetch: opts?.fetch,
    resolveHost: opts?.resolveHost,
    allowHttp: opts?.allowHttp,
  });
  const res = await safeFetch(url.toString(), { method: "HEAD" });
  if (!res.ok) {
    throw new ThermiteError(
      "INTERNAL",
      redactSecrets(`Direct URL metadata check failed (HTTP ${res.status}).`),
    );
  }
  const rawLen = res.headers.get("content-length");
  const parsedLen = rawLen ? Number.parseInt(rawLen, 10) : 0;
  const sizeBytes = Number.isFinite(parsedLen) && parsedLen >= 0 ? parsedLen : 0;
  const rawName = url.pathname.split("/").filter(Boolean).pop() ?? "artifact.bin";
  const fileName = assertSafeRelPath(decodeURIComponent(rawName));
  const files: ResolvedModelFile[] = [
    { path: fileName, sizeBytes, sha256: sha ?? null, isLfs: false },
  ];
  const { format, hasPickleWeights } = detectModelFormat([fileName]);
  const manifestDigest = computeManifestDigest(files, res.headers.get("etag") ?? undefined);
  const suggestedSlug = slugifyModel(fileName.replace(/\.[^.]+$/, ""));
  const suggestedTarget = `/models/${suggestedSlug.replace(/^ml\//, "")}`;

  return {
    sourceKind: "url",
    sourceUrl: url.toString(),
    gated: false,
    tokenConfigured: false,
    format,
    hasPickleWeights,
    totalBytes: sizeBytes,
    manifestDigest,
    suggestedSlug,
    suggestedTarget,
    files,
  };
}

export async function testHfToken(
  token: string,
  opts?: HfClientOptions,
): Promise<Readonly<{ ok: boolean; account?: string; gatedAccessNote: string }>> {
  const trimmed = token.trim();
  if (!trimmed) {
    return {
      ok: false,
      gatedAccessNote: "No Hugging Face token configured. Public repos work without a token.",
    };
  }
  const apiBase = (opts?.apiBase ?? HF_API_BASE).replace(/\/+$/, "");
  const safeFetch = createSafeFetch({
    baseFetch: opts?.fetch,
    resolveHost: opts?.resolveHost,
    allowHttp: opts?.allowHttp,
  });
  try {
    const res = await safeFetch(`${apiBase}/api/whoami-v2`, {
      method: "GET",
      headers: { authorization: `Bearer ${trimmed}`, accept: "application/json" },
    });
    if (!res.ok) {
      return {
        ok: false,
        gatedAccessNote: `Hugging Face rejected token (HTTP ${res.status}).`,
      };
    }
    const body = (await res.json()) as { name?: string; fullname?: string; type?: string };
    const account = body.name || body.fullname || undefined;
    return {
      ok: true,
      ...(account ? { account } : {}),
      gatedAccessNote: account
        ? `Token verified for "${account}" (read-only fetch scope).`
        : "Token verified with Hugging Face Hub.",
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      gatedAccessNote: `Token verification failed: ${redactSecrets(msg)}`,
    };
  }
}
