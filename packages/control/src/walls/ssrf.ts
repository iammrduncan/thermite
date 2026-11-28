import dns from "node:dns/promises";
import net from "node:net";
import { ThermiteError } from "@thermite/core/errors";

type R<T> = Readonly<T>;
type F1 = { baseFetch?: typeof fetch; resolveHost?: ResolveHost; maxRedirects?: number };
export type ResolveHost = (hostname: string) => Promise<readonly string[]>;
export type SsrfFetchOptions = R<F1 & { allowHosts?: readonly string[] }>;
export type PublicUrlCheck = R<{ url: URL; addresses: string[] }>;
const REDIRS = new Set([301, 302, 303, 307, 308]);
const forb = (m: string) => new ThermiteError("FORBIDDEN", m);
const stripB = (s: string) => s.replace(/^\s*\[?|\]?\s*$/g, "").toLowerCase();
const normH = (h: string) => stripB(h).replace(/\.$/, "");
const priv4 = ([a = 0, b = 0]: readonly number[]) => {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if ((a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
};
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = stripB(rawIp).split("%")[0] ?? "";
  if (net.isIPv4(ip)) return priv4(ip.split(".").map(Number));
  if (!net.isIPv6(ip)) return true;
  const s = ip.replace(/:(\d+\.\d+\.\d+\.\d+)$/, (_, v: string) => {
    const [a = 0, b = 0, c = 0, d = 0] = v.split(".").map(Number);
    return `:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  });
  const [l = "", r] = s.split("::");
  const [la, ra] = [l ? l.split(":") : [], r ? r.split(":") : []];
  const pad = r !== undefined ? Array<string>(8 - la.length - ra.length).fill("0") : [];
  const gs = [...la, ...pad, ...ra].map((x) => Number.parseInt(x, 16));
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = gs;
  const z4 = !g0 && !g1 && !g2 && !g3;
  if (z4 && ((!g4 && !g5 && !g6 && g7 <= 1) || (g4 === 0xffff && !g5))) return true;
  const nat64 = g0 === 0x64 && g1 === 0xff9b && !g2 && !g3 && !g4 && !g5;
  if ((z4 && !g4 && (g5 === 0xffff || !g5)) || nat64) return priv4([g6 >> 8, g6 & 0xff]);
  if (g0 === 0x2002 || (g0 === 0x100 && !g1 && !g2 && !g3)) return true;
  return (g0 & 0xfe00) === 0xfc00 || (g0 & 0xff80) === 0xfe80 || (g0 & 0xff00) === 0xff00;
}
export function matchesAllowedHost(hostname: string, allowHosts: readonly string[]): boolean {
  const h = normH(hostname);
  return allowHosts.some((raw) => {
    const p = normH(raw);
    if (!p) return false;
    return p.startsWith("*.") ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p;
  });
}
const defRes: ResolveHost = async (h) =>
  (await dns.lookup(h, { all: true, verbatim: true })).map((r) => r.address);
export async function assertPublicUrl(input: string | URL, resolveHost: ResolveHost = defRes) {
  const url = URL.parse(`${input}`);
  if (!url) throw new ThermiteError("VALIDATION_ERROR", `Invalid URL: ${String(input)}`);
  if (!/^https?:$/.test(url.protocol)) throw forb(`Blocked URL protocol: ${url.protocol}`);
  const host = normH(url.hostname);
  if (!host || host === "localhost" || host.endsWith(".localhost"))
    throw forb(`Blocked loopback host: ${host || url.hostname}`);
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) throw forb(`Blocked private/reserved IP: ${host}`);
    return { url, addresses: [host] };
  }
  const addrs = await resolveHost(host).catch((e) => {
    throw forb(`DNS lookup failed for ${host}: ${e instanceof Error ? e.message : String(e)}`);
  });
  if (!addrs.length) throw forb(`DNS lookup returned no addresses for ${host}`);
  for (const ip of addrs)
    if (isPrivateOrReservedIp(ip)) throw forb(`Host ${host} resolved to private IP: ${ip}`);
  return { url, addresses: [...addrs] };
}
export function createSsrfSafeFetch(opts?: SsrfFetchOptions) {
  const [baseFetch, maxR] = [opts?.baseFetch ?? fetch, opts?.maxRedirects ?? 5];
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    let [cur, reqInit] = [`${input}`, { ...init, redirect: "manual" } as RequestInit];
    for (let hop = 0; hop <= maxR; hop += 1) {
      const { url } = await assertPublicUrl(cur, opts?.resolveHost);
      if (opts?.allowHosts && !matchesAllowedHost(url.hostname, opts.allowHosts))
        throw forb(`Host not in allowlist: ${url.hostname}`);
      const res = await baseFetch(`${url}`, reqInit);
      const loc = res.headers.get("location");
      if (!REDIRS.has(res.status) || !loc) return res;
      void res.body?.cancel().catch(() => undefined);
      if (hop === maxR) break;
      const next = new URL(loc, url);
      if (next.origin !== url.origin && reqInit.headers) {
        const h = new Headers(reqInit.headers);
        for (const k of ["authorization", "cookie"]) h.delete(k);
        reqInit = { ...reqInit, headers: h };
      }
      cur = `${next}`;
    }
    throw forb(`Too many redirects (max ${maxR})`);
  };
}
