import dns from "node:dns/promises";
import { ThermiteError } from "@thermite/core/errors";
import {
  isIpLiteral,
  isPublicIp,
  isValidSafeHttpsUrl,
  normalizeHostname,
} from "@thermite/core/net";

export type ResolveHost = (hostname: string) => Promise<readonly string[]>;

export type SafeHttpsOptions = Readonly<{
  resolveHost?: ResolveHost;
}>;

export type SafeHttpsFetchOptions = Readonly<
  SafeHttpsOptions & {
    baseFetch?: typeof fetch;
    maxRedirects?: number;
    timeoutMs?: number;
  }
>;

export type SafeHttpsUrlResult = Readonly<{
  url: URL;
  addresses: readonly string[];
}>;

export const MAX_SSRF_REDIRECTS = 3;
export const DEFAULT_SSRF_TIMEOUT_MS = 10_000;
export const MAX_SSRF_TIMEOUT_MS = 10_000;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const STRIPPED_REDIRECT_HEADERS = [
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-api-key",
  "x-subscription-token",
] as const;

const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]{6,}=*/gi;
const EMBEDDED_CREDS_RE = /(https?:\/\/)([^/\s@]+)@/gi;

export function redactSensitiveText(input: string): string {
  return input.replace(BEARER_RE, "Bearer [REDACTED]").replace(EMBEDDED_CREDS_RE, "$1[REDACTED]@");
}

const defaultResolveHost: ResolveHost = async (hostname) =>
  (await dns.lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/**
 * Validates that `rawUrl` is a safe public HTTPS URL (via `@thermite/core/net` pure-JS checks)
 * AND resolves DNS to confirm every returned IP passes `isPublicIp()`.
 */
export async function assertSafeHttpsUrl(
  rawUrl: string | URL,
  opts?: SafeHttpsOptions,
): Promise<SafeHttpsUrlResult> {
  const raw = typeof rawUrl === "string" ? rawUrl.trim() : rawUrl.toString();
  if (!isValidSafeHttpsUrl(raw)) {
    throw new ThermiteError(
      "FORBIDDEN",
      `Blocked unsafe or non-public HTTPS URL: "${redactSensitiveText(raw)}".`,
    );
  }
  const url = new URL(raw);
  const host = normalizeHostname(url.hostname);
  if (!host) {
    throw new ThermiteError("FORBIDDEN", "URL hostname is empty.");
  }

  if (isIpLiteral(host)) {
    if (!isPublicIp(host)) {
      throw new ThermiteError("FORBIDDEN", `Blocked non-public IP literal "${host}".`);
    }
    return { url, addresses: [host] };
  }

  const resolver = opts?.resolveHost ?? defaultResolveHost;
  const addresses = await resolver(host).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ThermiteError(
      "FORBIDDEN",
      `DNS lookup failed for "${host}": ${redactSensitiveText(msg)}`,
    );
  });
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new ThermiteError("FORBIDDEN", `DNS lookup returned no addresses for "${host}".`);
  }
  for (const addr of addresses) {
    if (!isPublicIp(addr)) {
      throw new ThermiteError("FORBIDDEN", `Host "${host}" resolved to a non-public IP address.`);
    }
  }
  return { url, addresses: [...addresses] };
}

function stripSensitiveHeaders(rawHeaders: RequestInit["headers"]): Headers {
  const headers = new Headers(rawHeaders);
  for (const name of STRIPPED_REDIRECT_HEADERS) {
    headers.delete(name);
  }
  return headers;
}

/**
 * Thin HTTPS fetch wrapper enforcing:
 * - Public-IP DNS + URL SSRF checks on initial request and every redirect hop
 * - Manual redirects capped at `<= 3` hops
 * - Stripping `Authorization`, `Cookie`, and API-key headers on every redirect
 * - Strict timeout ceiling (`<= 10s`) combined with any caller `AbortSignal`
 */
export async function safeHttpsFetch(
  input: string | URL,
  init?: RequestInit,
  opts?: SafeHttpsFetchOptions,
): Promise<Response> {
  const baseFetch = opts?.baseFetch ?? globalThis.fetch;
  const maxRedirects = Math.min(
    MAX_SSRF_REDIRECTS,
    Math.max(0, Math.floor(opts?.maxRedirects ?? MAX_SSRF_REDIRECTS)),
  );
  const timeoutMs = Math.min(
    MAX_SSRF_TIMEOUT_MS,
    Math.max(100, Math.floor(opts?.timeoutMs ?? DEFAULT_SSRF_TIMEOUT_MS)),
  );

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = init?.signal
    ? AbortSignal.any([init.signal, timeoutSignal])
    : timeoutSignal;

  let current = typeof input === "string" ? input.trim() : input.toString();
  let reqInit: RequestInit = {
    ...init,
    redirect: "manual",
    signal: combinedSignal,
  };

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const { url } = await assertSafeHttpsUrl(current, { resolveHost: opts?.resolveHost });
    let res: Response;
    try {
      res = await baseFetch(url.toString(), reqInit);
    } catch (err) {
      if (timeoutSignal.aborted) {
        throw new ThermiteError("CONFLICT", `Remote HTTPS request timed out after ${timeoutMs}ms.`);
      }
      if (init?.signal?.aborted) {
        throw new ThermiteError("CONFLICT", "Remote HTTPS request aborted.");
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new ThermiteError(
        "INTERNAL",
        `Remote HTTPS request failed: ${redactSensitiveText(msg)}`,
      );
    }

    const location = res.headers.get("location");
    if (!REDIRECT_STATUSES.has(res.status) || !location) {
      return res;
    }

    void res.body?.cancel().catch(() => undefined);
    if (hop === maxRedirects) {
      break;
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, url);
    } catch {
      throw new ThermiteError("FORBIDDEN", "Remote server returned an invalid redirect URL.");
    }

    const nextHeaders = stripSensitiveHeaders(reqInit.headers);
    const switchToGet =
      res.status === 303 ||
      ((res.status === 301 || res.status === 302) &&
        (reqInit.method ?? "GET").toUpperCase() === "POST");

    reqInit = {
      ...reqInit,
      ...(switchToGet ? { method: "GET", body: undefined } : {}),
      headers: nextHeaders,
      redirect: "manual",
      signal: combinedSignal,
    };
    current = nextUrl.toString();
  }

  throw new ThermiteError(
    "FORBIDDEN",
    `Too many HTTP redirects (maximum ${maxRedirects} hops allowed).`,
  );
}

/** Reads a Fetch response body into a bounded `Uint8Array`, aborting immediately on overflow. */
export async function readResponseBytesBounded(
  res: Response,
  maxBytes: number,
  label = "Response body",
): Promise<Uint8Array> {
  const limit = Math.max(1, Math.floor(maxBytes));
  const declaredLen = res.headers.get("content-length");
  if (declaredLen !== null) {
    const parsed = Number.parseInt(declaredLen, 10);
    if (Number.isFinite(parsed) && parsed > limit) {
      void res.body?.cancel().catch(() => undefined);
      throw new ThermiteError("VALIDATION_ERROR", `${label} exceeds ${limit} byte limit.`);
    }
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > limit) {
      throw new ThermiteError("VALIDATION_ERROR", `${label} exceeds ${limit} byte limit.`);
    }
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new ThermiteError("VALIDATION_ERROR", `${label} exceeds ${limit} byte limit.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Reads a Fetch response body as strict UTF-8 text bounded to `maxBytes`. */
export async function readResponseTextBounded(
  res: Response,
  maxBytes: number,
  label = "Response body",
): Promise<string> {
  const bytes = await readResponseBytesBounded(res, maxBytes, label);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ThermiteError("VALIDATION_ERROR", `${label} is not valid UTF-8 text.`);
  }
}
