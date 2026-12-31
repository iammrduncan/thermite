export const OPENCODE_GO_PROVIDER_KIND = "opencode-go" as const;
export const OPENCODE_GO_DEFAULT_BASE_URL = "https://opencode.ai/inference/go/openai/v1" as const;
export const OPENCODE_GO_MODELS_URL = "https://opencode.ai/inference/go/v1/models" as const;
export const OPENCODE_GO_SESSION_HEADER = "x-opencode-session" as const;
export const MAX_OPENCODE_SESSION_ID_LENGTH = 128 as const;

const OPENCODE_GO_PATH_RE = /^\/inference\/go(?:\/|$)/i;
const SESSION_PREFIX = "ses_";

/**
 * Pure deterministic 64-bit (dual 32-bit FNV-1a) hex digest used only when a session ID must
 * be truncated or contains no ASCII identifier characters, keeping distinct inputs collision-free
 * without importing `node:crypto` into Sans-I/O core.
 */
function deterministicShortHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code & 0xff;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (code >>> 8) ^ (code & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const p1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const p2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `${p1}${p2}`.slice(0, 12);
}

/** Formats Thermite's honest client `User-Agent` header value for OpenCode Go requests. */
export function formatOpenCodeGoUserAgent(version: string): string {
  let cleaned = "";
  for (let i = 0; i < version.length; i += 1) {
    const code = version.charCodeAt(i);
    if (code > 0x20 && code < 0x7f) cleaned += version[i];
  }
  return cleaned ? `thermite/${cleaned}` : "thermite";
}

/**
 * Strictly matches OpenCode Go HTTPS URLs (`https://opencode.ai/inference/go` or subpaths) using
 * parsed URL components — never substring matching — rejecting non-HTTPS schemes, non-default
 * ports, embedded credentials, and lookalike hostnames such as `opencode.ai.evil.example`.
 */
export function isOpenCodeGoUrl(rawUrl?: string | null): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    parsed.hostname.toLowerCase() === "opencode.ai" &&
    parsed.port === "" &&
    !parsed.username &&
    !parsed.password &&
    OPENCODE_GO_PATH_RE.test(parsed.pathname)
  );
}

export type OpenCodeGoProviderInfo = Readonly<{
  kind?: string | null;
  baseUrl?: string | null;
}>;

/**
 * Returns `true` for native `opencode-go` catalog connections and for Custom OpenAI-compatible
 * connections targeting OpenCode Go's HTTPS inference URL.
 */
export function isOpenCodeGoProvider(info: OpenCodeGoProviderInfo): boolean {
  if (
    typeof info.kind === "string" &&
    info.kind.trim().toLowerCase() === OPENCODE_GO_PROVIDER_KIND
  ) {
    return true;
  }
  return isOpenCodeGoUrl(info.baseUrl);
}

/**
 * Resolves OpenCode Go's dedicated model catalog URL (`https://opencode.ai/inference/go/v1/models`)
 * when `baseUrl` targets OpenCode Go, or returns `undefined` for all other endpoints.
 */
export function resolveOpenCodeGoModelsUrl(baseUrl?: string | null): string | undefined {
  return isOpenCodeGoUrl(baseUrl) ? OPENCODE_GO_MODELS_URL : undefined;
}

/**
 * Produces a deterministic, ASCII-safe, bounded `ses_<sanitized>` value for OpenCode Go's
 * `x-opencode-session` routing header, preserving an existing `ses_` prefix when present.
 */
export function formatOpenCodeSessionId(sessionId?: string | null): string {
  const raw = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!raw) return `${SESSION_PREFIX}default`;
  const withoutPrefix = raw.startsWith(SESSION_PREFIX) ? raw.slice(SESSION_PREFIX.length) : raw;
  const sanitized = withoutPrefix.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  const maxBody = MAX_OPENCODE_SESSION_ID_LENGTH - SESSION_PREFIX.length;
  if (!sanitized) {
    return withoutPrefix
      ? `${SESSION_PREFIX}${deterministicShortHash(raw)}`
      : `${SESSION_PREFIX}default`;
  }
  if (sanitized.length <= maxBody) {
    return `${SESSION_PREFIX}${sanitized}`;
  }
  const suffix = `-${deterministicShortHash(raw)}`;
  const head = sanitized.slice(0, maxBody - suffix.length).replace(/-+$/, "");
  return `${SESSION_PREFIX}${head || "s"}${suffix}`;
}
