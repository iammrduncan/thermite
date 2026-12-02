import dns from "node:dns/promises";
import net from "node:net";
import { ThermiteError } from "@thermite/core/errors";

type S = string;
type R<T> = Readonly<T>;
export type ResolveProviderHost = (hostname: S) => Promise<readonly S[]>;
export type DnsCheckResult = R<{ ok: true; addresses: readonly S[] } | { ok: false; error: S }>;
export type SafeProviderFetchOptions = R<{
  allowHttpLan?: boolean;
  fetch?: typeof fetch;
  resolveHost?: ResolveProviderHost;
}>;
const LOOP4 = /^127(?:\.\d{1,3}){3}$/;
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
