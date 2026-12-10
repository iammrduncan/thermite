import { lookup } from "node:dns/promises";
import { chmod, mkdir, rm } from "node:fs/promises";
import net from "node:net";
import { dirname } from "node:path";
import {
  isBlockedHostName,
  isIpLiteral,
  isPublicIp,
  normalizeHostname,
  parseIpv4,
} from "@thermite/core/net";

const MAX_HEADER_BYTES = 16 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CONNECTIONS = 64;

export type ResolvedAddress = Readonly<{
  address: string;
  family: 4 | 6;
}>;

export type ResolveHostFn = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export type DialTargetFn = (opts: {
  ip: string;
  port: number;
  family: 4 | 6;
  host: string;
  timeoutMs: number;
}) => net.Socket;

export type EgressTargetDecision =
  | Readonly<{
      allowed: true;
      host: string;
      port: number;
      ip: string;
      family: 4 | 6;
    }>
  | Readonly<{
      allowed: false;
      statusCode: number;
      reason: string;
    }>;

export type CheckEgressTargetOptions = Readonly<{
  allowedDomains?: readonly string[];
  resolveHost?: ResolveHostFn;
}>;

export type NotebookEgressProxyOptions = Readonly<{
  socketPath: string;
  allowedDomains?: readonly string[];
  resolveHost?: ResolveHostFn;
  dialTarget?: DialTargetFn;
  dirMode?: number;
  connectTimeoutMs?: number;
  maxConnections?: number;
  socketMode?: number;
  onBlocked?: (info: { host: string; port: number; reason: string }) => void;
}>;

export type NotebookEgressProxy = Readonly<{
  readonly socketPath: string;
  close(): Promise<void>;
}>;

function normalizeAllowedDomain(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

export function matchesAllowedEgressDomain(
  hostname: string,
  allowedDomains?: readonly string[],
): boolean {
  if (!allowedDomains || allowedDomains.length === 0) return true;
  const host = normalizeHostname(hostname);
  if (!host) return false;
  for (const rawPattern of allowedDomains) {
    const pat = normalizeAllowedDomain(rawPattern);
    if (!pat) continue;
    if (pat.startsWith("*.")) {
      const suffix = pat.slice(1); // ".example.com"
      if (host.length > suffix.length && host.endsWith(suffix)) return true;
    } else if (pat.startsWith(".")) {
      const bare = pat.slice(1);
      if (host === bare || host.endsWith(pat)) return true;
    } else if (host === pat) {
      return true;
    }
  }
  return false;
}

async function defaultResolveHost(hostname: string): Promise<readonly ResolvedAddress[]> {
  const entries = await lookup(hostname, { all: true, verbatim: true });
  return entries.map((e) => ({
    address: e.address,
    family: e.family === 6 ? 6 : 4,
  }));
}

/**
 * Validates an outbound notebook egress target against `@thermite/core/net`'s `isPublicIp()`
 * and optional `allowedDomains`, resolving DNS once and returning the vetted IP to dial directly
 * (preventing DNS rebinding).
 */
export async function checkEgressTarget(
  rawHost: string,
  port: number,
  opts?: CheckEgressTargetOptions,
): Promise<EgressTargetDecision> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { allowed: false, statusCode: 400, reason: `Invalid target port: ${String(port)}` };
  }
  const trimmed = rawHost.trim();
  const host = normalizeHostname(trimmed);
  if (!host || /\s/.test(trimmed)) {
    return { allowed: false, statusCode: 400, reason: "Missing or invalid target host" };
  }

  if (opts?.allowedDomains && opts.allowedDomains.length > 0) {
    if (!matchesAllowedEgressDomain(host, opts.allowedDomains)) {
      return {
        allowed: false,
        statusCode: 403,
        reason: `Domain '${host}' is not in allowedNotebookEgressDomains`,
      };
    }
  }

  if (isIpLiteral(trimmed) || isIpLiteral(host)) {
    if (!isPublicIp(host)) {
      return {
        allowed: false,
        statusCode: 403,
        reason: `Blocked non-public IP address '${host}'`,
      };
    }
    const family: 4 | 6 = parseIpv4(host) !== null ? 4 : 6;
    return { allowed: true, host, port, ip: host, family };
  }

  if (isBlockedHostName(host)) {
    return {
      allowed: false,
      statusCode: 403,
      reason: `Blocked internal/local hostname '${host}'`,
    };
  }

  const resolver = opts?.resolveHost ?? defaultResolveHost;
  let resolved: readonly ResolvedAddress[];
  try {
    resolved = await resolver(host);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      allowed: false,
      statusCode: 502,
      reason: `DNS lookup failed for '${host}': ${detail}`,
    };
  }

  if (!resolved.length) {
    return {
      allowed: false,
      statusCode: 502,
      reason: `DNS lookup returned no records for '${host}'`,
    };
  }

  for (const rec of resolved) {
    if (!isPublicIp(rec.address)) {
      return {
        allowed: false,
        statusCode: 403,
        reason: `Blocked non-public resolved IP '${rec.address}' for '${host}'`,
      };
    }
  }

  const chosen = resolved[0];
  if (!chosen) {
    return {
      allowed: false,
      statusCode: 502,
      reason: `DNS lookup returned no records for '${host}'`,
    };
  }
  return {
    allowed: true,
    host,
    port,
    ip: chosen.address,
    family: chosen.family,
  };
}

function parseAuthorityHostPort(
  authority: string,
  defaultPort: number,
): { host: string; port: number } | null {
  const trimmed = authority.trim();
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes("@")) return null;
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx < 0) return null;
    const host = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (!rest) return { host, port: defaultPort };
    if (!rest.startsWith(":")) return null;
    const port = Number(rest.slice(1));
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx === -1) return { host: trimmed, port: defaultPort };
  // Unbracketed IPv6 literal without port is rejected for authority parsing.
  if (trimmed.indexOf(":") !== colonIdx) return null;
  const host = trimmed.slice(0, colonIdx);
  const port = Number(trimmed.slice(colonIdx + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function writeHttpError(sock: net.Socket, statusCode: number, reason: string): void {
  if (sock.destroyed || !sock.writable) return;
  const statusText =
    statusCode === 400
      ? "Bad Request"
      : statusCode === 403
        ? "Forbidden"
        : statusCode === 405
          ? "Method Not Allowed"
          : statusCode === 502
            ? "Bad Gateway"
            : "Error";
  const body = `${reason}\n`;
  sock.end(
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
      "Content-Type: text/plain; charset=utf-8\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      "Connection: close\r\n\r\n" +
      body,
  );
}

const HOP_BY_HOP_HEADERS = new Set([
  "proxy-connection",
  "proxy-authorization",
  "proxy-authenticate",
]);

function rewriteForwardHttpRequest(
  method: string,
  targetUrl: URL,
  httpVersion: string,
  rawHeaderLines: readonly string[],
): string {
  const pathAndQuery = `${targetUrl.pathname || "/"}${targetUrl.search}`;
  const outLines = [`${method} ${pathAndQuery} ${httpVersion}`];
  let hasHost = false;
  for (const line of rawHeaderLines) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(name)) continue;
    if (name === "host") hasHost = true;
    outLines.push(line);
  }
  if (!hasHost) {
    outLines.push(`Host: ${targetUrl.host}`);
  }
  return `${outLines.join("\r\n")}\r\n\r\n`;
}

/**
 * Starts a runner-hosted per-session Unix-socket HTTP/HTTPS CONNECT proxy enforcing SSRF checks
 * (`isPublicIp()`) and optional domain allowlists while the notebook container stays `--network=none`.
 */
export async function startNotebookEgressProxy(
  opts: NotebookEgressProxyOptions,
): Promise<NotebookEgressProxy> {
  const connectTimeoutMs = Math.max(
    100,
    Math.round(opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS),
  );
  const maxConnections = Math.max(1, Math.round(opts.maxConnections ?? DEFAULT_MAX_CONNECTIONS));
  const dialTarget: DialTargetFn =
    opts.dialTarget ??
    (({ ip, port, family, timeoutMs }) => {
      const sock = net.connect({ host: ip, port, family });
      sock.setTimeout(timeoutMs);
      return sock;
    });

  const dirMode = opts.dirMode ?? 0o700;
  await mkdir(dirname(opts.socketPath), { recursive: true, mode: dirMode });
  await chmod(dirname(opts.socketPath), dirMode);
  await rm(opts.socketPath, { force: true });

  const activeSockets = new Set<net.Socket>();

  const handleClient = (client: net.Socket) => {
    if (activeSockets.size >= maxConnections) {
      writeHttpError(client, 503, "Too many concurrent egress proxy connections");
      client.destroy();
      return;
    }
    activeSockets.add(client);
    client.once("close", () => activeSockets.delete(client));
    client.on("error", () => {});

    let headerBuf = Buffer.alloc(0);
    let handled = false;

    const onData = (chunk: Buffer) => {
      if (handled) return;
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const headerEnd = headerBuf.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (headerBuf.byteLength > MAX_HEADER_BYTES) {
          handled = true;
          client.off("data", onData);
          writeHttpError(client, 400, "Proxy request headers too large");
          client.destroy();
        }
        return;
      }

      handled = true;
      client.off("data", onData);
      client.pause();

      const headerBlock = headerBuf.subarray(0, headerEnd).toString("latin1");
      const remainder = headerBuf.subarray(headerEnd + 4);
      const lines = headerBlock.split("\r\n");
      const reqLine = lines[0] ?? "";
      const parts = reqLine.split(" ");
      const method = (parts[0] ?? "").toUpperCase();
      const target = parts[1] ?? "";
      const httpVersion = parts[2] || "HTTP/1.1";
      const headerLines = lines.slice(1);

      void (async () => {
        if (method === "CONNECT") {
          const parsed = parseAuthorityHostPort(target, 443);
          if (!parsed) {
            writeHttpError(client, 400, "Invalid CONNECT target");
            return;
          }
          const decision = await checkEgressTarget(parsed.host, parsed.port, {
            allowedDomains: opts.allowedDomains,
            resolveHost: opts.resolveHost,
          });
          if (!decision.allowed) {
            opts.onBlocked?.({ host: parsed.host, port: parsed.port, reason: decision.reason });
            writeHttpError(client, decision.statusCode, decision.reason);
            return;
          }

          const upstream = dialTarget({
            ip: decision.ip,
            port: decision.port,
            family: decision.family,
            host: decision.host,
            timeoutMs: connectTimeoutMs,
          });
          let established = false;
          const cleanupBoth = () => {
            if (!client.destroyed) client.destroy();
            if (!upstream.destroyed) upstream.destroy();
          };
          upstream.once("timeout", () => {
            if (!established) writeHttpError(client, 504, "Upstream connect timed out");
            cleanupBoth();
          });
          upstream.once("error", (err) => {
            if (!established) {
              writeHttpError(client, 502, `Upstream connect failed: ${err.message}`);
            }
            cleanupBoth();
          });
          upstream.once("connect", () => {
            established = true;
            upstream.setTimeout(0);
            if (client.destroyed) {
              upstream.destroy();
              return;
            }
            client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (remainder.byteLength > 0) upstream.write(remainder);
            client.resume();
            client.pipe(upstream);
            upstream.pipe(client);
          });
          client.once("close", () => {
            if (!upstream.destroyed) upstream.destroy();
          });
          return;
        }

        // Plain HTTP forward proxy request (e.g. `GET http://example.com/path HTTP/1.1`)
        let targetUrl: URL;
        try {
          targetUrl = new URL(target);
        } catch {
          writeHttpError(client, 400, "Proxy requires absolute HTTP URL or CONNECT tunnel");
          return;
        }
        if (targetUrl.protocol !== "http:") {
          writeHttpError(client, 403, `Unsupported proxy URL scheme: ${targetUrl.protocol}`);
          return;
        }
        const host = targetUrl.hostname;
        const port = targetUrl.port ? Number(targetUrl.port) : 80;
        const decision = await checkEgressTarget(host, port, {
          allowedDomains: opts.allowedDomains,
          resolveHost: opts.resolveHost,
        });
        if (!decision.allowed) {
          opts.onBlocked?.({ host, port, reason: decision.reason });
          writeHttpError(client, decision.statusCode, decision.reason);
          return;
        }

        const upstream = dialTarget({
          ip: decision.ip,
          port: decision.port,
          family: decision.family,
          host: decision.host,
          timeoutMs: connectTimeoutMs,
        });
        let connected = false;
        const cleanupBoth = () => {
          if (!client.destroyed) client.destroy();
          if (!upstream.destroyed) upstream.destroy();
        };
        upstream.once("timeout", () => {
          if (!connected) writeHttpError(client, 504, "Upstream connect timed out");
          cleanupBoth();
        });
        upstream.once("error", (err) => {
          if (!connected) {
            writeHttpError(client, 502, `Upstream connect failed: ${err.message}`);
          }
          cleanupBoth();
        });
        upstream.once("connect", () => {
          connected = true;
          upstream.setTimeout(0);
          if (client.destroyed) {
            upstream.destroy();
            return;
          }
          const rewritten = rewriteForwardHttpRequest(method, targetUrl, httpVersion, headerLines);
          upstream.write(rewritten);
          if (remainder.byteLength > 0) upstream.write(remainder);
          client.resume();
          client.pipe(upstream);
          upstream.pipe(client);
        });
        client.once("close", () => {
          if (!upstream.destroyed) upstream.destroy();
        });
      })().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        writeHttpError(client, 502, msg);
        client.destroy();
      });
    };

    client.on("data", onData);
  };

  const server = net.createServer(handleClient);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });

  await chmod(opts.socketPath, opts.socketMode ?? 0o660);

  let closed = false;
  return {
    socketPath: opts.socketPath,
    async close() {
      if (closed) return;
      closed = true;
      for (const sock of activeSockets) {
        sock.destroy();
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(opts.socketPath, { force: true }).catch(() => {});
    },
  };
}
