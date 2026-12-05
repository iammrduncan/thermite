import dns from "node:dns/promises";
import net from "node:net";
import { isValidRuntimeArtifactName } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";

export type ResolveHost = (hostname: string) => Promise<readonly string[]>;

export type SafeUrlOptions = Readonly<{
  resolveHost?: ResolveHost;
  allowHttp?: boolean;
  allowHosts?: readonly string[];
}>;

export type SafeFetchOptions = Readonly<
  SafeUrlOptions & {
    baseFetch?: typeof fetch;
    maxRedirects?: number;
    redirectAllowHosts?: readonly string[];
  }
>;

export type SafeUrlResult = Readonly<{ url: URL; addresses: readonly string[] }>;

export const TRUSTED_HF_CDN_HOSTS: readonly string[] = Object.freeze([
  "huggingface.co",
  "*.huggingface.co",
  "cdn-lfs.hf.co",
  "cdn-lfs-us-1.hf.co",
  "cdn-lfs-eu-1.hf.co",
  "*.hf.co",
  "cas-bridge.xethub.hf.co",
  "transfer.xethub.hf.co",
  "*.xethub.hf.co",
  "*.cloudfront.net",
  "*.amazonaws.com",
  "*.storage.googleapis.com",
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const HF_TOKEN_RE = /\bhf_[A-Za-z0-9_-]{4,}\b/g;
const PREP_TOKEN_RE = /\bthm_ml_[A-Za-z0-9._-]{4,}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi;
const EMBEDDED_CREDS_RE = /(https?:\/\/)([^/\s@]+)@/gi;

export function redactSecrets(input: string): string {
  return input
    .replace(HF_TOKEN_RE, "hf_[REDACTED]")
    .replace(PREP_TOKEN_RE, "thm_ml_[REDACTED]")
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(EMBEDDED_CREDS_RE, "$1[REDACTED]@");
}

function stripBrackets(raw: string): string {
  return raw.replace(/^\s*\[?|\]?\s*$/g, "").toLowerCase();
}

function normalizeHost(host: string): string {
  return stripBrackets(host).replace(/\.$/, "");
}

function isPrivateIpv4Octets(octets: readonly number[]): boolean {
  const a = octets[0] ?? 0;
  const b = octets[1] ?? 0;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if ((a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = stripBrackets(rawIp).split("%")[0] ?? "";
  if (net.isIPv4(ip)) {
    return isPrivateIpv4Octets(ip.split(".").map(Number));
  }
  if (!net.isIPv6(ip)) return true;
  const expanded = ip.replace(/:(\d+\.\d+\.\d+\.\d+)$/, (_, v4: string) => {
    const [a = 0, b = 0, c = 0, d = 0] = v4.split(".").map(Number);
    return `:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  });
  const [left = "", right] = expanded.split("::");
  const leftParts = left ? left.split(":") : [];
  const rightParts = right ? right.split(":") : [];
  const pad =
    right !== undefined ? Array<string>(8 - leftParts.length - rightParts.length).fill("0") : [];
  const groups = [...leftParts, ...pad, ...rightParts].map((x) => Number.parseInt(x, 16));
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const zeroLead = !g0 && !g1 && !g2 && !g3;
  if (zeroLead && ((!g4 && !g5 && !g6 && g7 <= 1) || (g4 === 0xffff && !g5))) return true;
  const isNat64 = g0 === 0x64 && g1 === 0xff9b && !g2 && !g3 && !g4 && !g5;
  if ((zeroLead && !g4 && (g5 === 0xffff || !g5)) || isNat64) {
    return isPrivateIpv4Octets([g6 >> 8, g6 & 0xff]);
  }
  if (g0 === 0x2002 || (g0 === 0x100 && !g1 && !g2 && !g3)) return true;
  return (g0 & 0xfe00) === 0xfc00 || (g0 & 0xff80) === 0xfe80 || (g0 & 0xff00) === 0xff00;
}

export function matchesAllowedHost(hostname: string, allowHosts: readonly string[]): boolean {
  const host = normalizeHost(hostname);
  return allowHosts.some((raw) => {
    const pat = normalizeHost(raw);
    if (!pat) return false;
    return pat.startsWith("*.")
      ? host.endsWith(pat.slice(1)) && host.length > pat.length - 1
      : host === pat;
  });
}

const defaultResolveHost: ResolveHost = async (hostname) =>
  (await dns.lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

export async function assertSafeRemoteUrl(
  input: string | URL,
  opts?: SafeUrlOptions,
): Promise<SafeUrlResult> {
  const raw = typeof input === "string" ? input.trim() : input.toString();
  const url = URL.parse(raw);
  if (!url) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid URL: ${redactSecrets(raw)}`);
  }
  if (url.username || url.password) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "URLs with embedded credentials (user:pass@) are forbidden.",
    );
  }
  const allowedProto = opts?.allowHttp ? /^https?:$/ : /^https:$/;
  if (!allowedProto.test(url.protocol)) {
    throw new ThermiteError(
      "FORBIDDEN",
      `Blocked URL protocol "${url.protocol}" (HTTPS required).`,
    );
  }
  const host = normalizeHost(url.hostname);
  if (!host || host === "localhost" || host.endsWith(".localhost")) {
    throw new ThermiteError("FORBIDDEN", `Blocked loopback host: ${host || url.hostname}`);
  }
  if (opts?.allowHosts && !matchesAllowedHost(host, opts.allowHosts)) {
    throw new ThermiteError("FORBIDDEN", `Host "${host}" is not in the trusted allowlist.`);
  }
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new ThermiteError("FORBIDDEN", `Blocked private or reserved IP address: ${host}`);
    }
    return { url, addresses: [host] };
  }
  const resolver = opts?.resolveHost ?? defaultResolveHost;
  const addresses = await resolver(host).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ThermiteError("FORBIDDEN", `DNS lookup failed for ${host}: ${redactSecrets(msg)}`);
  });
  if (addresses.length === 0) {
    throw new ThermiteError("FORBIDDEN", `DNS lookup returned no addresses for ${host}`);
  }
  for (const addr of addresses) {
    if (isPrivateOrReservedIp(addr)) {
      throw new ThermiteError("FORBIDDEN", `Host "${host}" resolved to private/reserved IP.`);
    }
  }
  return { url, addresses: [...addresses] };
}

export function createSafeFetch(opts?: SafeFetchOptions) {
  const baseFetch = opts?.baseFetch ?? fetch;
  const maxRedirects = opts?.maxRedirects ?? 5;
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    let current = typeof input === "string" ? input : input.toString();
    let reqInit: RequestInit = { ...init, redirect: "manual" };

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const allowHosts =
        hop === 0 ? opts?.allowHosts : (opts?.redirectAllowHosts ?? opts?.allowHosts);
      const { url } = await assertSafeRemoteUrl(current, {
        resolveHost: opts?.resolveHost,
        allowHttp: opts?.allowHttp,
        allowHosts,
      });
      const res = await baseFetch(url.toString(), reqInit);
      const location = res.headers.get("location");
      if (!REDIRECT_STATUSES.has(res.status) || !location) {
        return res;
      }
      void res.body?.cancel().catch(() => undefined);
      if (hop === maxRedirects) break;
      const next = new URL(location, url);
      if (next.origin !== url.origin && reqInit.headers) {
        const headers = new Headers(reqInit.headers);
        headers.delete("authorization");
        headers.delete("cookie");
        reqInit = { ...reqInit, headers };
      }
      current = next.toString();
    }
    throw new ThermiteError("FORBIDDEN", `Too many redirects (max ${maxRedirects}).`);
  };
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function assertSafeRelPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    hasControlChar(trimmed)
  ) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Unsafe relative path: "${redactSecrets(rawPath)}"`,
    );
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Path traversal rejected: "${redactSecrets(rawPath)}"`,
      );
    }
  }
  return segments.join("/");
}

export function assertValidSlug(slug: string): string {
  const trimmed = slug.trim();
  if (!isValidRuntimeArtifactName(trimmed)) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid model slug "${redactSecrets(slug)}".`);
  }
  return trimmed;
}
