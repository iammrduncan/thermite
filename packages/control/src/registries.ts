import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { THERMITE_VERSION } from "@thermite/core";
import { ThermiteError } from "@thermite/core/errors";
import {
  DEFAULT_REGISTRY_CACHE_TTL_MS,
  isSystemRegistryActive,
  isValidRegistryUrl,
  type PluginsRegistryV1,
  PluginsRegistryV1Schema,
  type ReleasesRegistryV1,
  ReleasesRegistryV1Schema,
  resolveSystemRegistriesSettings,
  type SystemRegistriesSettings,
  type SystemRegistryKey,
  type TemplatesRegistryV1,
  TemplatesRegistryV1Schema,
} from "@thermite/core/registries";
import {
  assertSafeProviderUrl,
  defaultResolveProviderHost,
  isBlockedProviderIp,
  type ResolveProviderHost,
  verifySafeProviderHost,
} from "./providers/ssrf.ts";

export const DEFAULT_REGISTRY_TIMEOUT_MS = 10_000;
export const MAX_REGISTRY_RESPONSE_BYTES = 2 * 1024 * 1024;

export type SystemRegistryPayloadMap = Readonly<{
  templates: TemplatesRegistryV1;
  plugins: PluginsRegistryV1;
  updates: ReleasesRegistryV1;
}>;

export type RegistryFetchSource = "remote" | "bundled" | "offline";

export type RegistryFetchResult<T> = Readonly<{
  key: SystemRegistryKey;
  source: RegistryFetchSource;
  data: T | null;
  url: string;
  cached: boolean;
  revalidated: boolean;
  etag?: string;
  fetchedAtMs?: number;
  error?: string;
  localVersion: string;
}>;

export type SafeRegistryUrlOptions = Readonly<{
  allowLoopback?: boolean;
  allowHttpLan?: boolean;
  resolveHost?: ResolveProviderHost;
}>;

export type FetchRegistryOptions = Readonly<{
  settings?: SystemRegistriesSettings;
  forceRefresh?: boolean;
  signal?: AbortSignal;
}>;

export type SystemRegistryClientOptions = Readonly<{
  settings?: SystemRegistriesSettings;
  getSettings?: () => SystemRegistriesSettings | Promise<SystemRegistriesSettings>;
  fetch?: typeof fetch;
  resolveHost?: ResolveProviderHost;
  now?: () => number;
  cacheTtlMs?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  allowLoopback?: boolean;
  allowHttpLan?: boolean;
  repoRoot?: string;
  bundledPaths?: Readonly<Partial<Record<SystemRegistryKey, string | null>>>;
  localVersion?: string;
}>;

export interface SystemRegistryClient {
  fetch<K extends SystemRegistryKey>(
    key: K,
    opts?: FetchRegistryOptions,
  ): Promise<RegistryFetchResult<SystemRegistryPayloadMap[K]>>;
  getTemplates(opts?: FetchRegistryOptions): Promise<RegistryFetchResult<TemplatesRegistryV1>>;
  getPlugins(opts?: FetchRegistryOptions): Promise<RegistryFetchResult<PluginsRegistryV1>>;
  getUpdates(opts?: FetchRegistryOptions): Promise<RegistryFetchResult<ReleasesRegistryV1>>;
  clearCache(key?: SystemRegistryKey): void;
}

type CacheEntry = {
  url: string;
  data: unknown;
  etag?: string;
  fetchedAtMs: number;
  expiresAtMs: number;
};

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const REGISTRY_SCHEMAS = {
  templates: TemplatesRegistryV1Schema,
  plugins: PluginsRegistryV1Schema,
  updates: ReleasesRegistryV1Schema,
} as const;

function normalizeHost(rawHost: string): string {
  return (
    rawHost
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .replace(/\.+$/, "")
      .split("%")[0] ?? ""
  );
}

function parseIpv6Groups(ip: string): number[] | null {
  const expandedV4 = ip.replace(/:(\d+\.\d+\.\d+\.\d+)$/, (_, v4: string) => {
    const [a = 0, b = 0, c = 0, d = 0] = v4.split(".").map(Number);
    return `:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  });
  const [left = "", right] = expandedV4.split("::");
  const leftParts = left ? left.split(":") : [];
  const rightParts = right ? right.split(":") : [];
  const pad =
    right !== undefined
      ? Array<string>(Math.max(0, 8 - leftParts.length - rightParts.length)).fill("0")
      : [];
  const groups = [...leftParts, ...pad, ...rightParts].map((part) => Number.parseInt(part, 16));
  if (groups.length !== 8 || groups.some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff)) {
    return null;
  }
  return groups;
}

export function isLoopbackRegistryHost(rawHost: string): boolean {
  const host = normalizeHost(rawHost);
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (net.isIPv4(host)) {
    const first = Number(host.split(".")[0]);
    return first === 127;
  }
  if (!net.isIPv6(host)) return false;
  const gs = parseIpv6Groups(host);
  if (!gs) return true;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = gs;
  const z4 = !g0 && !g1 && !g2 && !g3;
  // ::1 loopback
  if (z4 && !g4 && !g5 && !g6 && g7 === 1) return true;
  // IPv4-mapped, IPv4-compatible, IPv4-translated, and NAT64 forms of IPv4 loopback (first octet 127)
  const nat64 = g0 === 0x64 && g1 === 0xff9b && !g2 && !g3 && !g4 && !g5;
  if ((z4 && ((!g4 && (g5 === 0xffff || !g5)) || (g4 === 0xffff && !g5))) || nat64) {
    return g6 >> 8 === 127;
  }
  // 6to4 (2002:7f00::/24)
  if (g0 === 0x2002 && g1 >> 8 === 127) return true;
  return false;
}

/**
 * Validates that a registry URL is well-formed, uses http(s) without embedded credentials,
 * is not a cloud metadata/reserved/loopback target (unless `allowLoopback: true`), and
 * resolves exclusively to allowed IP addresses.
 */
export async function assertSafeRegistryUrl(
  rawUrl: string,
  opts?: SafeRegistryUrlOptions,
): Promise<string> {
  const trimmed = rawUrl.trim();
  if (!isValidRegistryUrl(trimmed)) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid registry URL "${trimmed}".`);
  }
  const parsed = URL.parse(trimmed);
  if (!parsed) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid registry URL "${trimmed}".`);
  }
  const host = normalizeHost(parsed.hostname);
  if (!host) {
    throw new ThermiteError("VALIDATION_ERROR", "Registry URL hostname is empty.");
  }
  if (!opts?.allowLoopback && isLoopbackRegistryHost(host)) {
    throw new ThermiteError("VALIDATION_ERROR", `Blocked loopback registry host "${host}".`);
  }
  if (isBlockedProviderIp(host)) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Blocked metadata/reserved registry host "${host}".`,
    );
  }

  const safeUrl = assertSafeProviderUrl(trimmed, Boolean(opts?.allowHttpLan));
  const dnsCheck = await verifySafeProviderHost(
    safeUrl,
    opts?.resolveHost ?? defaultResolveProviderHost,
  );
  if (!dnsCheck.ok) {
    throw new ThermiteError("INTERNAL", dnsCheck.error);
  }
  for (const ip of dnsCheck.addresses) {
    if (isBlockedProviderIp(ip)) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Blocked metadata/reserved IP "${ip}" for registry host "${host}".`,
      );
    }
    if (!opts?.allowLoopback && isLoopbackRegistryHost(ip)) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Blocked loopback IP "${ip}" for registry host "${host}".`,
      );
    }
  }
  return safeUrl;
}

function isFileSync(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveBundledRegistryPath(
  key: SystemRegistryKey,
  repoRoot: string,
  overrides?: Readonly<Partial<Record<SystemRegistryKey, string | null>>>,
): string | null {
  if (overrides && Object.hasOwn(overrides, key)) {
    const custom = overrides[key];
    return typeof custom === "string" && custom.trim() ? resolve(custom.trim()) : null;
  }
  if (key === "templates") {
    return join(repoRoot, "examples", "registry.json");
  }
  if (key === "plugins") {
    const envPluginsDir = process.env.THERMITE_PLUGINS_DIR?.trim();
    if (envPluginsDir) {
      const candidate = join(resolve(envPluginsDir), "registry.json");
      if (isFileSync(candidate)) return candidate;
    }
    return join(repoRoot, "plugins", "registry.json");
  }
  return null;
}

async function readBundledRegistry<K extends SystemRegistryKey>(
  key: K,
  filePath: string | null,
): Promise<SystemRegistryPayloadMap[K] | null> {
  if (!filePath || !isFileSync(filePath)) return null;
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    const validated = REGISTRY_SCHEMAS[key].safeParse(parsed);
    return validated.success ? (validated.data as SystemRegistryPayloadMap[K]) : null;
  } catch {
    return null;
  }
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const contentLength = res.headers.get("content-length");
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Registry response exceeds maximum size (${maxBytes} bytes).`,
      );
    }
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Registry response exceeds maximum size (${maxBytes} bytes).`,
      );
    }
    return new TextDecoder().decode(buf);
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
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Registry response exceeds maximum size (${maxBytes} bytes).`,
        );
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
  return new TextDecoder().decode(combined);
}

function buildAbortSignal(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createSystemRegistryClient(
  opts: SystemRegistryClientOptions = {},
): SystemRegistryClient {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const resolveHost = opts.resolveHost ?? defaultResolveProviderHost;
  const now = opts.now ?? (() => Date.now());
  const cacheTtlMs =
    typeof opts.cacheTtlMs === "number" && Number.isFinite(opts.cacheTtlMs) && opts.cacheTtlMs >= 0
      ? opts.cacheTtlMs
      : DEFAULT_REGISTRY_CACHE_TTL_MS;
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_REGISTRY_TIMEOUT_MS;
  const maxResponseBytes =
    typeof opts.maxResponseBytes === "number" &&
    Number.isFinite(opts.maxResponseBytes) &&
    opts.maxResponseBytes > 0
      ? opts.maxResponseBytes
      : MAX_REGISTRY_RESPONSE_BYTES;
  const allowLoopback = Boolean(opts.allowLoopback);
  const allowHttpLan = Boolean(opts.allowHttpLan);
  const repoRoot = opts.repoRoot ? resolve(opts.repoRoot) : DEFAULT_REPO_ROOT;
  const localVersion = opts.localVersion ?? THERMITE_VERSION;

  const cache = new Map<SystemRegistryKey, CacheEntry>();

  const loadBundled = async <K extends SystemRegistryKey>(
    key: K,
  ): Promise<SystemRegistryPayloadMap[K] | null> => {
    const filePath = resolveBundledRegistryPath(key, repoRoot, opts.bundledPaths);
    return readBundledRegistry(key, filePath);
  };

  const fetchRegistry = async <K extends SystemRegistryKey>(
    key: K,
    callOpts?: FetchRegistryOptions,
  ): Promise<RegistryFetchResult<SystemRegistryPayloadMap[K]>> => {
    const rawSettings =
      callOpts?.settings ?? (opts.getSettings ? await opts.getSettings() : opts.settings);
    const settings = resolveSystemRegistriesSettings(rawSettings);
    const entry = settings[key];

    if (!isSystemRegistryActive(settings, key)) {
      const data = await loadBundled(key);
      return {
        key,
        source: settings.offlineMode ? "offline" : "bundled",
        data,
        url: entry.url,
        cached: false,
        revalidated: false,
        localVersion,
      };
    }

    const nowMs = now();
    const existing = cache.get(key);
    const sameUrlCached = existing && existing.url === entry.url ? existing : undefined;

    if (sameUrlCached && !callOpts?.forceRefresh && nowMs < sameUrlCached.expiresAtMs) {
      return {
        key,
        source: "remote",
        data: sameUrlCached.data as SystemRegistryPayloadMap[K],
        url: entry.url,
        cached: true,
        revalidated: false,
        ...(sameUrlCached.etag ? { etag: sameUrlCached.etag } : {}),
        fetchedAtMs: sameUrlCached.fetchedAtMs,
        localVersion,
      };
    }

    const fallback = async (
      reason: string,
    ): Promise<RegistryFetchResult<SystemRegistryPayloadMap[K]>> => {
      const data = await loadBundled(key);
      return {
        key,
        source: "bundled",
        data,
        url: entry.url,
        cached: false,
        revalidated: false,
        error: reason,
        localVersion,
      };
    };

    let safeUrl: string;
    try {
      safeUrl = await assertSafeRegistryUrl(entry.url, {
        allowLoopback,
        allowHttpLan,
        resolveHost,
      });
    } catch (err) {
      return fallback(errorMessage(err));
    }

    const headers: Record<string, string> = { accept: "application/json" };
    if (sameUrlCached?.etag) {
      headers["if-none-match"] = sameUrlCached.etag;
    }

    let res: Response;
    try {
      res = await fetchFn(safeUrl, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: buildAbortSignal(timeoutMs, callOpts?.signal),
      });
    } catch (err) {
      return fallback(errorMessage(err));
    }

    if (
      res.type === "opaqueredirect" ||
      (res.status >= 300 && res.status < 400 && res.status !== 304)
    ) {
      await res.body?.cancel().catch(() => undefined);
      return fallback(`Blocked redirect response (${res.status || "opaque"}) from registry.`);
    }

    if (res.status === 304) {
      await res.body?.cancel().catch(() => undefined);
      if (!sameUrlCached) {
        return fallback("Received HTTP 304 Not Modified without a cached registry entry.");
      }
      const nextEtag = res.headers.get("etag")?.trim() || sameUrlCached.etag;
      cache.set(key, {
        url: entry.url,
        data: sameUrlCached.data,
        ...(nextEtag ? { etag: nextEtag } : {}),
        fetchedAtMs: nowMs,
        expiresAtMs: nowMs + cacheTtlMs,
      });
      return {
        key,
        source: "remote",
        data: sameUrlCached.data as SystemRegistryPayloadMap[K],
        url: entry.url,
        cached: true,
        revalidated: true,
        ...(nextEtag ? { etag: nextEtag } : {}),
        fetchedAtMs: nowMs,
        localVersion,
      };
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return fallback(`Registry request failed with HTTP ${res.status}.`);
    }

    let parsedJson: unknown;
    try {
      const text = await readBoundedText(res, maxResponseBytes);
      parsedJson = JSON.parse(text);
    } catch (err) {
      return fallback(errorMessage(err));
    }

    const validated = REGISTRY_SCHEMAS[key].safeParse(parsedJson);
    if (!validated.success) {
      return fallback(
        `Registry payload failed schema validation (${validated.error.issues[0]?.message ?? "invalid payload"}).`,
      );
    }

    const etag = res.headers.get("etag")?.trim() || undefined;
    const data = validated.data as SystemRegistryPayloadMap[K];
    cache.set(key, {
      url: entry.url,
      data,
      ...(etag ? { etag } : {}),
      fetchedAtMs: nowMs,
      expiresAtMs: nowMs + cacheTtlMs,
    });

    return {
      key,
      source: "remote",
      data,
      url: entry.url,
      cached: false,
      revalidated: false,
      ...(etag ? { etag } : {}),
      fetchedAtMs: nowMs,
      localVersion,
    };
  };

  return {
    fetch: fetchRegistry,
    getTemplates: (callOpts) => fetchRegistry("templates", callOpts),
    getPlugins: (callOpts) => fetchRegistry("plugins", callOpts),
    getUpdates: (callOpts) => fetchRegistry("updates", callOpts),
    clearCache: (key) => {
      if (key) cache.delete(key);
      else cache.clear();
    },
  };
}
