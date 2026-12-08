/**
 * Pure Sans-I/O IPv4/IPv6 CIDR and safe HTTPS URL SSRF helpers.
 * Zero `node:*` imports, zero clock/RNG/env/network access (Tenet #4).
 */

export type Ipv4Octets = readonly [number, number, number, number];
export type Ipv6Groups = readonly [number, number, number, number, number, number, number, number];

export const MAX_SAFE_URL_LENGTH = 2048;

const WHITESPACE_RE = /\s/;
const HTTPS_SCHEME_RE = /^https:\/\//i;
const IPV4_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;
const IPV6_GROUP_RE = /^[0-9a-fA-F]{1,4}$/;
const NUMERIC_TLD_RE = /^\d/;

const BLOCKED_EXACT_HOSTS = new Set([
  "localhost",
  "local",
  "internal",
  "localdomain",
  "localhost.localdomain",
  "home.arpa",
  "metadata",
  "metadata.goog",
  "metadata.google.internal",
  "instance-data",
  "instance-data.ec2.internal",
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
  ".metadata.goog",
] as const;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function unwrapBrackets(raw: string): string | null {
  if (raw.startsWith("[") || raw.endsWith("]")) {
    if (!raw.startsWith("[") || !raw.endsWith("]")) return null;
    return raw.slice(1, -1);
  }
  return raw;
}

function extractRawAuthority(urlWithScheme: string): string {
  const schemeSep = urlWithScheme.indexOf("://");
  if (schemeSep === -1) return "";
  const afterScheme = urlWithScheme.slice(schemeSep + 3);
  const authEnd = afterScheme.search(/[/?#]/);
  return authEnd === -1 ? afterScheme : afterScheme.slice(0, authEnd);
}

/**
 * Normalizes a hostname string by trimming, lowercasing, removing matching IPv6 brackets, and
 * stripping trailing DNS root dots.
 */
export function normalizeHostname(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  const unwrapped =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return unwrapped.replace(/\.+$/, "");
}

/**
 * Strictly parses a canonical dotted-decimal IPv4 address (`a.b.c.d`).
 * Rejects leading zeros (octal ambiguity), short forms, integer/hex forms, and whitespace.
 */
export function parseIpv4(raw: string): Ipv4Octets | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 15) return null;
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!IPV4_OCTET_RE.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out.push(n);
  }
  return [out[0] ?? 0, out[1] ?? 0, out[2] ?? 0, out[3] ?? 0];
}

function parseIpv6SegmentList(tokens: readonly string[], allowIpv4Tail: boolean): number[] | null {
  const groups: number[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? "";
    if (!token) return null;
    if (token.includes(".")) {
      if (!allowIpv4Tail || i !== tokens.length - 1) return null;
      const v4 = parseIpv4(token);
      if (!v4) return null;
      groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      continue;
    }
    if (!IPV6_GROUP_RE.test(token)) return null;
    groups.push(Number.parseInt(token, 16));
  }
  return groups;
}

/**
 * Strictly parses an IPv6 literal (with optional matching `[...]` brackets and optional embedded
 * IPv4 tail). Rejects zone identifiers (`%...`), multiple `::`, and malformed group counts.
 */
export function parseIpv6(raw: string): Ipv6Groups | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 64) return null;
  if (WHITESPACE_RE.test(raw) || raw.includes("%")) return null;
  const unwrapped = unwrapBrackets(raw);
  if (!unwrapped?.includes(":")) return null;
  if (unwrapped.includes(":::")) return null;

  const doubleColonParts = unwrapped.split("::");
  if (doubleColonParts.length > 2) return null;

  let groups: number[];
  if (doubleColonParts.length === 2) {
    const leftRaw = doubleColonParts[0] ?? "";
    const rightRaw = doubleColonParts[1] ?? "";
    if (leftRaw.startsWith(":") || leftRaw.endsWith(":")) return null;
    if (rightRaw.startsWith(":") || rightRaw.endsWith(":")) return null;
    const leftTokens = leftRaw.length > 0 ? leftRaw.split(":") : [];
    const rightTokens = rightRaw.length > 0 ? rightRaw.split(":") : [];
    const left = parseIpv6SegmentList(leftTokens, false);
    const right = parseIpv6SegmentList(rightTokens, true);
    if (!left || !right) return null;
    const missing = 8 - left.length - right.length;
    // RFC 4291: `::` must compress at least one 16-bit zero group.
    if (missing < 1) return null;
    groups = [...left, ...Array<number>(missing).fill(0), ...right];
  } else {
    if (unwrapped.startsWith(":") || unwrapped.endsWith(":")) return null;
    const parsed = parseIpv6SegmentList(unwrapped.split(":"), true);
    if (parsed?.length !== 8) return null;
    groups = parsed;
  }

  if (groups.length !== 8) return null;
  return [
    groups[0] ?? 0,
    groups[1] ?? 0,
    groups[2] ?? 0,
    groups[3] ?? 0,
    groups[4] ?? 0,
    groups[5] ?? 0,
    groups[6] ?? 0,
    groups[7] ?? 0,
  ];
}

/** Returns `true` when `raw` is a valid IPv4 or IPv6 address literal (including zoned IPv6). */
export function isIpLiteral(raw: string): boolean {
  if (typeof raw !== "string" || raw.length === 0) return false;
  if (parseIpv4(raw) !== null) return true;
  const unwrapped = unwrapBrackets(raw);
  if (!unwrapped) return false;
  const zoneIdx = unwrapped.indexOf("%");
  const candidate = zoneIdx === -1 ? unwrapped : unwrapped.slice(0, zoneIdx);
  if (zoneIdx !== -1 && zoneIdx === unwrapped.length - 1) return false;
  return parseIpv6(candidate) !== null;
}

/**
 * Pure-JS IPv4 globally-routable check per IANA IPv4 Special-Purpose Address Registry (RFC 6890).
 * Blocks `0.0.0.0/8`, RFC 1918 private, RFC 6598 shared/CGNAT, loopback, link-local / cloud IMDS,
 * IETF protocol assignments, RFC 5737 documentation ranges, 6to4 relay anycast, RFC 2544
 * benchmarking, multicast, and reserved/broadcast ranges.
 */
function isPublicIpv4(octets: Ipv4Octets): boolean {
  const [a, b, c] = octets;
  // 0/8 ("this network")
  if (a === 0) return false;
  // RFC 1918: 10/8
  if (a === 10) return false;
  // RFC 6598: 100.64/10 (Shared Address Space / CGNAT / Tailscale / Alibaba metadata)
  if (a === 100 && (b & 0xc0) === 64) return false;
  // RFC 1122: loopback (127/8)
  if (a === 127) return false;
  // RFC 3927: link-local & cloud metadata IMDS (169.254/16)
  if (a === 169 && b === 254) return false;
  // RFC 1918: 172.16/12
  if (a === 172 && b >= 16 && b <= 31) return false;
  // RFC 6890: IETF Protocol Assignments (192.0.0/24)
  if (a === 192 && b === 0 && c === 0) return false;
  // RFC 5737: TEST-NET-1 documentation (192.0.2.0/24)
  if (a === 192 && b === 0 && c === 2) return false;
  // RFC 7526: deprecated 6to4 relay anycast (192.88.99/24)
  if (a === 192 && b === 88 && c === 99) return false;
  // RFC 1918: 192.168/16
  if (a === 192 && b === 168) return false;
  // RFC 2544: benchmarking (198.18/15)
  if (a === 198 && (b === 18 || b === 19)) return false;
  // RFC 5737: TEST-NET-2 documentation (198.51.100.0/24)
  if (a === 198 && b === 51 && c === 100) return false;
  // RFC 5737: TEST-NET-3 documentation (203.0.113.0/24)
  if (a === 203 && b === 0 && c === 113) return false;
  // RFC 5771 multicast (224/4) and RFC 1112 reserved / broadcast (240/4)
  if (a >= 224) return false;
  return true;
}

/**
 * Pure-JS IPv6 globally-routable check per IANA IPv6 Special-Purpose Address Registry (RFC 6890).
 * Delegates IPv4-mapped IPv6 (`::ffff:0:0/96`) to `isPublicIpv4`, enforces Global Unicast
 * `2000::/3` (automatically blocking `::`, `::1`, `::/96`, `::ffff:0:0:0/96`, NAT64 `64:ff9b::/96`
 * & `64:ff9b:1::/48`, discard `100::/64`, ULA `fc00::/7`, link-local `fe80::/10`, site-local
 * `fec0::/10`, and multicast `ff00::/8`), and excludes non-global prefixes inside `2000::/3`.
 */
function isPublicIpv6(groups: Ipv6Groups): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;

  // IPv4-mapped IPv6 (::ffff:0:0/96) -> evaluate embedded IPv4 address.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPublicIpv4([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }

  // Only IANA Global Unicast (2000::/3) is globally routable.
  if ((g0 & 0xe000) !== 0x2000) return false;

  // 2001:0000::/23 — IETF Protocol Assignments, Teredo (2001::/32), Benchmarking (2001:2::/48),
  // ORCHID (2001:10::/28), ORCHIDv2 (2001:20::/28).
  if (g0 === 0x2001 && (g1 & 0xfe00) === 0x0000) return false;

  // 2001:db8::/32 — Documentation (RFC 3849).
  if (g0 === 0x2001 && g1 === 0x0db8) return false;

  // 2002::/16 — Deprecated 6to4 (RFC 7526, embeds arbitrary IPv4 addresses).
  if (g0 === 0x2002) return false;

  // 3fff::/20 — Documentation (RFC 9637).
  if (g0 === 0x3fff && (g1 & 0xf000) === 0x0000) return false;

  return true;
}

/**
 * Returns `true` ONLY if `rawIp` parses strictly as a globally-routable public IPv4 or IPv6
 * address (fail-closed: returns `false` on malformed, zoned, loopback, private, CGNAT, link-local,
 * ULA, multicast, benchmark, documentation, or reserved addresses).
 */
export function isPublicIp(rawIp: string): boolean {
  if (typeof rawIp !== "string") return false;
  const trimmed = rawIp.trim();
  if (!trimmed || WHITESPACE_RE.test(trimmed) || trimmed.includes("%")) return false;
  const v4 = parseIpv4(trimmed);
  if (v4) return isPublicIpv4(v4);
  const v6 = parseIpv6(trimmed);
  if (v6) return isPublicIpv6(v6);
  return false;
}

/**
 * Returns `true` when `rawHost` refers to loopback (`localhost`, `*.localhost`, IPv4 loopback,
 * `::1`, or IPv4-mapped/compatible/translated/NAT64/6to4 forms of IPv4 loopback).
 */
export function isLoopbackHost(rawHost: string): boolean {
  if (typeof rawHost !== "string") return false;
  const normalized = normalizeHostname(rawHost).split("%")[0] ?? "";
  if (!normalized) return false;
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true;
  const v4 = parseIpv4(normalized);
  if (v4) return v4[0] === 127;
  const v6 = parseIpv6(normalized);
  if (!v6) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = v6;
  const z4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  // ::1
  if (z4 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true;
  // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d), IPv4-translated (::ffff:0:a.b.c.d),
  // and NAT64 well-known prefix (64:ff9b::a.b.c.d).
  const isNat64 = g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  const isV4Embed =
    (z4 && ((g4 === 0 && (g5 === 0xffff || g5 === 0)) || (g4 === 0xffff && g5 === 0))) || isNat64;
  if (isV4Embed) return ((g6 >> 8) & 0xff) === 127;
  // 6to4 (2002:7f00::/24)
  if (g0 === 0x2002 && ((g1 >> 8) & 0xff) === 127) return true;
  return false;
}

/**
 * Returns `true` if a non-IP hostname is locally scoped, internal, metadata-reserved, single-label,
 * or structurally unsafe for outbound public HTTPS requests.
 */
export function isBlockedHostName(rawHost: string): boolean {
  if (typeof rawHost !== "string") return true;
  const host = normalizeHostname(rawHost);
  if (!host || host.includes("..") || WHITESPACE_RE.test(host) || hasControlChars(host)) {
    return true;
  }
  if (BLOCKED_EXACT_HOSTS.has(host)) return true;
  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) return true;
  }
  // Single-label hostnames (e.g. Docker/Kubernetes service names `postgres`, `nats`, `metadata`)
  // are never valid public internet domains.
  if (!host.includes(".")) return true;
  const labels = host.split(".");
  const tld = labels[labels.length - 1] ?? "";
  if (!tld || NUMERIC_TLD_RE.test(tld)) return true;
  return false;
}

/**
 * Pure-JS static SSRF validation for outbound public HTTPS URLs:
 * - Strict `https://` scheme only (no `http:`, `file:`, `ftp:`, `data:`, `javascript:`, etc.)
 * - Rejects whitespace, ASCII control chars, oversized URLs (`> 2048` chars), embedded userinfo
 *   (`user:pass@`, `user@`, `@`), and authority backslashes (`\`)
 * - Rejects `localhost`, `.local`, `.internal`, `.localdomain`, `.home.arpa`, cloud metadata hosts,
 *   and single-label internal hostnames
 * - If the host is an IPv4 or IPv6 literal (including WHATWG-canonicalized octal/hex/integer IPv4
 *   and IPv4-mapped IPv6), requires `isPublicIp(...) === true`
 *
 * Callers performing actual network fetches MUST also resolve DNS and verify every returned IP
 * with `isPublicIp(ip)` to prevent DNS rebinding.
 */
export function isValidSafeHttpsUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string") return false;
  if (rawUrl.length === 0 || rawUrl.length > MAX_SAFE_URL_LENGTH) return false;
  if (WHITESPACE_RE.test(rawUrl) || hasControlChars(rawUrl)) return false;
  if (!HTTPS_SCHEME_RE.test(rawUrl)) return false;

  const rawAuthority = extractRawAuthority(rawUrl);
  if (!rawAuthority || rawAuthority.includes("@") || rawAuthority.includes("\\")) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsed.protocol !== "https:") return false;
  if (parsed.username.length > 0 || parsed.password.length > 0) return false;
  if (!parsed.hostname) return false;

  const rawHost = parsed.hostname.toLowerCase();
  if (rawHost.startsWith("[") || rawHost.endsWith("]")) {
    return isPublicIp(rawHost);
  }

  // Reject trailing-dot IP literals (e.g. `127.0.0.1.` or `1.1.1.1.`) even when WHATWG `URL`
  // normalizes the trailing dot away from `parsed.hostname`.
  const rawAuthHost = rawAuthority.split(":")[0]?.toLowerCase() ?? "";
  const stripped = rawHost.replace(/\.+$/, "");
  if (!stripped) return false;
  if (parseIpv4(stripped) !== null) {
    if (rawHost.endsWith(".") || rawAuthHost.endsWith(".")) return false;
    return isPublicIp(stripped);
  }

  if (isBlockedHostName(stripped)) return false;
  return true;
}
