import dns from "node:dns/promises";
import net from "node:net";
import { ThermiteError } from "@thermite/core/errors";
import {
  isBlockedHostName,
  isIpLiteral,
  isLoopbackHost,
  isPublicIp,
  isValidSafeHttpsUrl,
  MAX_SAFE_URL_LENGTH,
  normalizeHostname,
} from "@thermite/core/net";

type S = string;
type R<T> = Readonly<T>;
export type ResolveProviderHost = (hostname: S) => Promise<readonly S[]>;
export type DnsCheckResult = R<{ ok: true; addresses: readonly S[] } | { ok: false; error: S }>;
export type SafeProviderFetchOptions = R<{
  allowHttpLan?: boolean;
  fetch?: typeof fetch;
  resolveHost?: ResolveProviderHost;
}>;
export const DEFAULT_PUBLIC_FETCH_TIMEOUT_MS = 10_000;
export const DEFAULT_PUBLIC_FETCH_MAX_REDIRECTS = 3;
export const DEFAULT_PUBLIC_FETCH_MAX_BYTES = 2 * 1024 * 1024;
export type SafePublicHttpsUrlOptions = R<{
  allowLoopback?: boolean;
  resolveHost?: ResolveProviderHost;
}>;
export type SafePublicFetchOptions = R<{
  method?: "GET" | "HEAD";
  headers?: R<Record<S, S>>;
  fetch?: typeof fetch;
  resolveHost?: ResolveProviderHost;
  allowLoopback?: boolean;
  maxRedirects?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}>;
export type SafePublicFetchResult = R<{
  response: Response;
  finalUrl: S;
  redirects: number;
}>;
const LOOP4 = /^127(?:\.\d{1,3}){3}$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_REDIRECT_HEADERS = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
] as const;
const WHITESPACE_RE = /\s/;
const META_HOSTS = new Set(
  "0.0.0.0 :: fd00:ec2::254 metadata.google.internal metadata.goog metadata instance-data instance-data.ec2.internal".split(
    " ",
  ),
);
const bad = (m: S) => new ThermiteError("VALIDATION_ERROR", m);
const normHost = (h: S) =>
  h
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
const isLoop = (h: S) => ["localhost", "::1", "[::1]"].includes(h.toLowerCase()) || LOOP4.test(h);
const blockedV4 = (a: number, b: number, c: number, d: number) =>
  a === 0 || (a === 169 && b === 254) || (a === 100 && b === 100 && c === 100 && d === 200);
const isMetaHost = (h: S) => META_HOSTS.has(h) || h.endsWith(".metadata.google.internal");

export const defaultResolveProviderHost: ResolveProviderHost = async (h) =>
  (await dns.lookup(h, { all: true, verbatim: true })).map((r) => r.address);

export function normalizeProviderBaseUrl(rawUrl: S, opts?: R<{ allowHttpLan?: boolean }>): S {
  const t = rawUrl.trim();
  const u = t ? URL.parse(t) : null;
  if (!u) throw bad(`Invalid provider baseUrl "${t}".`);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw bad(`Bad scheme "${u.protocol}".`);
  if (u.username || u.password) throw bad("Provider baseUrl must not include credentials.");
  if (u.protocol === "http:" && !opts?.allowHttpLan && !isLoop(u.hostname))
    throw bad("Plain HTTP baseUrl requires allowHttpLan or loopback.");
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}${u.search}`;
}

export function isBlockedProviderIp(rawIp: S): boolean {
  const ip = normHost(rawIp).split("%")[0] ?? "";
  if (net.isIPv4(ip)) {
    const [a = 0, b = 0, c = 0, d = 0] = ip.split(".").map(Number);
    return blockedV4(a, b, c, d);
  }
  if (!net.isIPv6(ip)) return false;
  const s = ip.replace(/:(\d+\.\d+\.\d+\.\d+)$/, (_, v: S) => {
    const [a = 0, b = 0, c = 0, d = 0] = v.split(".").map(Number);
    return `:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  });
  const [l = "", r] = s.split("::");
  const [la, ra] = [l ? l.split(":") : [], r ? r.split(":") : []];
  const pad = r !== undefined ? Array<S>(Math.max(0, 8 - la.length - ra.length)).fill("0") : [];
  const gs = [...la, ...pad, ...ra].map((x) => Number.parseInt(x, 16));
  if (gs.length !== 8 || gs.some((n) => !Number.isFinite(n))) return true;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = gs;
  const z4 = !g0 && !g1 && !g2 && !g3;
  if (z4 && !g4 && !g5 && !g6 && !g7) return true;
  if (z4 && !g4 && !g5 && !g6 && g7 === 1) return false;
  const nat64 = g0 === 0x64 && g1 === 0xff9b && !g2 && !g3 && !g4 && !g5;
  if ((z4 && ((!g4 && (g5 === 0xffff || !g5)) || (g4 === 0xffff && !g5))) || nat64)
    return blockedV4(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  if (g0 === 0x2002 && blockedV4(g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff)) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  return g0 === 0xfd00 && g1 === 0x0ec2 && !g2 && !g3 && !g4 && !g5 && !g6 && g7 === 0x0254;
}

export function assertSafeProviderUrl(rawUrl: S, allowHttpLan: boolean): S {
  const t = rawUrl.trim();
  const u = t ? URL.parse(t) : null;
  if (!u || (u.protocol !== "https:" && u.protocol !== "http:"))
    throw bad(`Invalid provider baseUrl "${t}".`);
  const host = normHost(u.hostname);
  if (isMetaHost(host) || isBlockedProviderIp(host))
    throw bad(`Blocked metadata/reserved host "${host}".`);
  return normalizeProviderBaseUrl(t, { allowHttpLan });
}

export async function verifySafeProviderHost(
  urlOrHost: S,
  resolveHost: ResolveProviderHost = defaultResolveProviderHost,
): Promise<DnsCheckResult> {
  const u = urlOrHost.includes("://") ? URL.parse(urlOrHost.trim()) : null;
  if (urlOrHost.includes("://") && !u) throw bad(`Invalid provider baseUrl "${urlOrHost}".`);
  const host = normHost(u ? u.hostname : urlOrHost);
  if (!host) throw bad("Provider hostname is empty.");
  if (isMetaHost(host)) throw bad(`Blocked metadata/reserved host "${host}".`);
  if (net.isIP(host)) {
    if (isBlockedProviderIp(host)) throw bad(`Blocked metadata/reserved IP "${host}".`);
    return { ok: true, addresses: [host] };
  }
  let addrs: readonly S[];
  try {
    addrs = await resolveHost(host);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "DNS lookup failed." };
  }
  if (!addrs.length) return { ok: false, error: `DNS lookup returned no addresses for "${host}".` };
  for (const ip of addrs) {
    if (isBlockedProviderIp(ip))
      throw bad(`Blocked metadata/reserved IP "${ip}" for host "${host}".`);
  }
  return { ok: true, addresses: addrs };
}

export async function assertNoRedirectResponse(res: Response): Promise<Response> {
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => undefined);
    throw bad(`Blocked redirect response (${res.status || "opaque"}) from provider endpoint.`);
  }
  return res;
}

export function createSafeProviderFetch(opts?: SafeProviderFetchOptions): typeof fetch {
  const baseFetch = opts?.fetch ?? globalThis.fetch;
  const [allowHttpLan, resolveHost] = [
    Boolean(opts?.allowHttpLan),
    opts?.resolveHost ?? defaultResolveProviderHost,
  ];
  return async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const safeUrl = assertSafeProviderUrl(rawUrl, allowHttpLan);
    const dnsCheck = await verifySafeProviderHost(safeUrl, resolveHost);
    if (!dnsCheck.ok) throw new ThermiteError("INTERNAL", dnsCheck.error);
    return assertNoRedirectResponse(await baseFetch(safeUrl, { ...init, redirect: "manual" }));
  };
}

function hasAsciiControlChars(value: S): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function extractRawAuthority(rawUrl: S): S {
  const sepIdx = rawUrl.indexOf("://");
  if (sepIdx === -1) return "";
  const rest = rawUrl.slice(sepIdx + 3);
  const endIdx = rest.search(/[/?#]/);
  return endIdx === -1 ? rest : rest.slice(0, endIdx);
}

/**
 * Strict public-IP SSRF validation for outbound HTTPS URLs (registries, templates, plugin tarballs).
 * Enforces `@thermite/core/net` `isValidSafeHttpsUrl` + `isPublicIp` on both literal hosts and
 * every DNS-resolved address (blocking private RFC 1918, RFC 6598 CGNAT, loopback, link-local/IMDS,
 * IPv6 ULA, documentation, benchmark, multicast, and reserved ranges).
 *
 * `allowLoopback: true` is strictly for isolated loopback test servers and permits only loopback
 * hosts (still rejecting metadata/private/reserved IPs).
 */
export async function assertSafePublicHttpsUrl(
  rawUrl: S,
  opts?: SafePublicHttpsUrlOptions,
): Promise<S> {
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_SAFE_URL_LENGTH ||
    WHITESPACE_RE.test(trimmed) ||
    hasAsciiControlChars(trimmed)
  ) {
    throw bad(`Invalid URL "${trimmed}".`);
  }
  const rawAuth = extractRawAuthority(trimmed);
  if (!rawAuth || rawAuth.includes("@") || rawAuth.includes("\\")) {
    throw bad(`Invalid or disallowed URL authority "${trimmed}".`);
  }
  const parsed = URL.parse(trimmed);
  if (!parsed) throw bad(`Invalid URL "${trimmed}".`);
  if (parsed.username || parsed.password) {
    throw bad("URL must not include embedded credentials.");
  }

  const host = normalizeHostname(parsed.hostname);
  if (!host) throw bad("URL hostname is empty.");

  const allowLoopback = opts?.allowLoopback === true;
  const resolveHost = opts?.resolveHost ?? defaultResolveProviderHost;
  const hostIsLoopback = isLoopbackHost(host);

  if (hostIsLoopback) {
    if (!allowLoopback) {
      throw bad(`Blocked loopback host "${host}".`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw bad(`Disallowed URL scheme "${parsed.protocol}".`);
    }
    if (!isIpLiteral(host)) {
      let addrs: readonly S[];
      try {
        addrs = await resolveHost(host);
      } catch (err) {
        throw new ThermiteError(
          "INTERNAL",
          err instanceof Error ? err.message : "DNS lookup failed.",
        );
      }
      if (!addrs.length) {
        throw new ThermiteError("INTERNAL", `DNS lookup returned no addresses for "${host}".`);
      }
      for (const ip of addrs) {
        if (!isLoopbackHost(ip) && !isPublicIp(ip)) {
          throw bad(`Blocked metadata/reserved or non-public IP "${ip}" for host "${host}".`);
        }
      }
    }
    return parsed.toString();
  }

  if (isIpLiteral(host)) {
    if (!isPublicIp(host)) {
      throw bad(`Blocked metadata/reserved or non-public IP "${host}".`);
    }
  } else if (isBlockedHostName(host)) {
    throw bad(`Blocked metadata/reserved or internal host "${host}".`);
  }

  if (!isValidSafeHttpsUrl(trimmed)) {
    throw bad(`Invalid or disallowed HTTPS URL "${trimmed}".`);
  }

  if (!isIpLiteral(host)) {
    let addrs: readonly S[];
    try {
      addrs = await resolveHost(host);
    } catch (err) {
      throw new ThermiteError(
        "INTERNAL",
        err instanceof Error ? err.message : "DNS lookup failed.",
      );
    }
    if (!addrs.length) {
      throw new ThermiteError("INTERNAL", `DNS lookup returned no addresses for "${host}".`);
    }
    for (const ip of addrs) {
      if (isLoopbackHost(ip)) {
        throw bad(`Blocked loopback IP "${ip}" for host "${host}".`);
      }
      if (!isPublicIp(ip)) {
        throw bad(`Blocked metadata/reserved or non-public IP "${ip}" for host "${host}".`);
      }
    }
  }

  return parsed.toString();
}

function buildPublicFetchSignal(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
}

/**
 * Performs an SSRF-hardened outbound public HTTPS fetch with a bounded manual redirect loop
 * (`<= 3` hops for 301/302/303/307/308), re-running strict public-IP + DNS SSRF validation on
 * every redirect hop and stripping sensitive headers (`Authorization`, `Proxy-Authorization`,
 * `Cookie`, `X-Api-Key`) on redirect.
 */
export async function fetchSafePublicHttps(
  rawUrl: S,
  opts?: SafePublicFetchOptions,
): Promise<SafePublicFetchResult> {
  const baseFetch = opts?.fetch ?? globalThis.fetch;
  const method = opts?.method ?? "GET";
  const allowLoopback = opts?.allowLoopback === true;
  const resolveHost = opts?.resolveHost ?? defaultResolveProviderHost;
  const rawMaxRedirects = opts?.maxRedirects ?? DEFAULT_PUBLIC_FETCH_MAX_REDIRECTS;
  const maxRedirects =
    typeof rawMaxRedirects === "number" && Number.isFinite(rawMaxRedirects)
      ? Math.min(Math.max(0, Math.trunc(rawMaxRedirects)), DEFAULT_PUBLIC_FETCH_MAX_REDIRECTS)
      : DEFAULT_PUBLIC_FETCH_MAX_REDIRECTS;
  const timeoutMs =
    typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_PUBLIC_FETCH_TIMEOUT_MS;
  const signal = buildPublicFetchSignal(timeoutMs, opts?.signal);

  const reqHeaders = new Headers(opts?.headers);
  let currentUrl = rawUrl;

  for (let hop = 0; ; hop += 1) {
    let safeUrl: S;
    try {
      safeUrl = await assertSafePublicHttpsUrl(currentUrl, { allowLoopback, resolveHost });
    } catch (err) {
      if (hop > 0) {
        const reason = err instanceof Error ? err.message : String(err);
        throw bad(`Blocked redirect target "${currentUrl}": ${reason}`);
      }
      throw err;
    }

    const res = await baseFetch(safeUrl, {
      method,
      headers: Object.fromEntries(reqHeaders.entries()),
      redirect: "manual",
      signal,
    });

    if (res.type === "opaqueredirect") {
      await res.body?.cancel().catch(() => undefined);
      throw bad("Blocked redirect response (opaque).");
    }

    if (res.status === 304) {
      return { response: res, finalUrl: safeUrl, redirects: hop };
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      if (!REDIRECT_STATUSES.has(res.status)) {
        throw bad(`Blocked redirect response (${res.status}).`);
      }
      if (hop >= maxRedirects) {
        throw bad(`Blocked redirect: exceeded maximum of ${maxRedirects} redirects.`);
      }
      const location = res.headers.get("location")?.trim();
      if (!location) {
        throw bad(`Blocked redirect response (${res.status}) without Location header.`);
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, safeUrl);
      } catch {
        throw bad(`Blocked redirect with invalid Location header "${location}".`);
      }
      for (const h of SENSITIVE_REDIRECT_HEADERS) {
        reqHeaders.delete(h);
      }
      currentUrl = nextUrl.toString();
      continue;
    }

    return { response: res, finalUrl: safeUrl, redirects: hop };
  }
}

export async function readBoundedBytes(
  res: Response,
  maxBytes: number,
  label = "Response",
): Promise<Uint8Array> {
  const contentLength = res.headers.get("content-length");
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw bad(`${label} exceeds maximum size (${maxBytes} bytes).`);
    }
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw bad(`${label} exceeds maximum size (${maxBytes} bytes).`);
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw bad(`${label} exceeds maximum size (${maxBytes} bytes).`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export async function readBoundedText(
  res: Response,
  maxBytes: number,
  label = "Response",
): Promise<S> {
  const bytes = await readBoundedBytes(res, maxBytes, label);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
