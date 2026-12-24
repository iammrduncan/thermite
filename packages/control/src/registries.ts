import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { THERMITE_VERSION } from "@thermite/core";
import { parseSimpleYaml } from "@thermite/core/campaign";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import { isLoopbackHost } from "@thermite/core/net";
import {
  DEFAULT_REGISTRY_CACHE_TTL_MS,
  isSystemRegistryActive,
  type PluginsRegistryV1,
  PluginsRegistryV1Schema,
  type ReleasesRegistryV1,
  ReleasesRegistryV1Schema,
  resolveSystemRegistriesSettings,
  SHA256_HEX_RE,
  type SystemRegistriesSettings,
  type SystemRegistryKey,
  TEMPLATE_ID_RE,
  type TemplateRegistryEntryV1,
  type TemplatesRegistryV1,
  TemplatesRegistryV1Schema,
} from "@thermite/core/registries";
import {
  assertSafePublicHttpsUrl,
  DEFAULT_PUBLIC_FETCH_MAX_REDIRECTS,
  DEFAULT_PUBLIC_FETCH_TIMEOUT_MS,
  defaultResolveProviderHost,
  fetchSafePublicHttps,
  type ResolveProviderHost,
  readBoundedBytes,
  readBoundedText,
  type SafePublicFetchResult,
} from "./providers/ssrf.ts";

export const DEFAULT_REGISTRY_TIMEOUT_MS = DEFAULT_PUBLIC_FETCH_TIMEOUT_MS;
export const MAX_REGISTRY_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_TEMPLATE_YAML_BYTES = 64 * 1024;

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

export type TemplateYamlFetchResult = Readonly<{
  yaml: string;
  sha256: string;
  source: "remote" | "cache" | "bundled";
  fetchedAtMs?: number;
  stale?: boolean;
  warning?: string;
}>;

export type SafeRegistryUrlOptions = Readonly<{
  allowLoopback?: boolean;
  resolveHost?: ResolveProviderHost;
}>;

export type FetchRegistryOptions = Readonly<{
  settings?: SystemRegistriesSettings;
  forceRefresh?: boolean;
  signal?: AbortSignal;
}>;

export type FetchTemplateYamlOptions = Readonly<{
  registrySource: RegistryFetchSource;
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
  getBundledPlugins?(): Promise<PluginsRegistryV1 | null>;
  getUpdates(opts?: FetchRegistryOptions): Promise<RegistryFetchResult<ReleasesRegistryV1>>;
  getTemplateYaml(
    entry: TemplateRegistryEntryV1,
    opts: FetchTemplateYamlOptions,
  ): Promise<TemplateYamlFetchResult>;
  resolveTemplateDevice(entry: TemplateRegistryEntryV1): Promise<string | undefined>;
  clearCache(key?: SystemRegistryKey): void;
}

type CacheEntry = {
  url: string;
  data: unknown;
  etag?: string;
  fetchedAtMs: number;
  expiresAtMs: number;
};

type YamlCacheEntry = {
  yaml: string;
  fetchedAtMs: number;
  expiresAtMs: number;
};

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const TEMPLATE_CATEGORY_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const EXAMPLE_YAML_PATH_RE =
  /\/examples\/([a-z0-9][a-z0-9-]{0,63})\/([a-z0-9][a-z0-9-]{0,127})\/thermite\.yaml$/;
const KNOWN_DEVICE_TAGS = ["cuda", "rocm", "metal", "vulkan", "cpu"] as const;

const REGISTRY_SCHEMAS = {
  templates: TemplatesRegistryV1Schema,
  plugins: PluginsRegistryV1Schema,
  updates: ReleasesRegistryV1Schema,
} as const;

export function isLoopbackRegistryHost(rawHost: string): boolean {
  return isLoopbackHost(rawHost);
}

/**
 * Validates that a registry URL is strict public HTTPS (or loopback strictly when
 * `allowLoopback: true`) with no embedded credentials, and resolves exclusively to globally
 * routable public IP addresses via `@thermite/core/net` `isPublicIp` + `isValidSafeHttpsUrl`.
 */
export async function assertSafeRegistryUrl(
  rawUrl: string,
  opts?: SafeRegistryUrlOptions,
): Promise<string> {
  return assertSafePublicHttpsUrl(rawUrl, {
    allowLoopback: opts?.allowLoopback === true,
    resolveHost: opts?.resolveHost,
  });
}

function isFileSync(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveInside(rootDir: string, ...segments: string[]): string | null {
  const rootAbs = resolve(rootDir);
  const target = resolve(rootAbs, ...segments);
  const rel = relative(rootAbs, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || !target.startsWith(`${rootAbs}${sep}`)) {
    return null;
  }
  return target;
}

function isRealFileInside(rootDir: string, filePath: string): boolean {
  try {
    if (!existsSync(rootDir) || !existsSync(filePath)) return false;
    const realRoot = realpathSync(rootDir);
    const realFile = realpathSync(filePath);
    const rel = relative(realRoot, realFile);
    if (
      !rel ||
      rel.startsWith("..") ||
      isAbsolute(rel) ||
      !realFile.startsWith(`${realRoot}${sep}`)
    ) {
      return false;
    }
    return statSync(realFile).isFile();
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
  if (key === "updates") {
    return join(repoRoot, "releases.json");
  }
  return null;
}

function resolveBundledTemplateYamlPath(
  examplesRoot: string,
  entry: TemplateRegistryEntryV1,
): string | null {
  if (!TEMPLATE_ID_RE.test(entry.id)) return null;
  const candidateCategories: string[] = [];
  for (const rawCat of entry.categories) {
    const cat = rawCat.trim().toLowerCase();
    if (TEMPLATE_CATEGORY_RE.test(cat) && !candidateCategories.includes(cat)) {
      candidateCategories.push(cat);
    }
  }
  const parsedUrl = URL.parse(entry.yamlUrl);
  if (parsedUrl) {
    const match = EXAMPLE_YAML_PATH_RE.exec(parsedUrl.pathname);
    if (
      match?.[1] &&
      match[2] === entry.id &&
      TEMPLATE_CATEGORY_RE.test(match[1]) &&
      !candidateCategories.includes(match[1])
    ) {
      candidateCategories.push(match[1]);
    }
  }
  for (const cat of candidateCategories) {
    const candidate = resolveInside(examplesRoot, cat, entry.id, "thermite.yaml");
    if (candidate && isRealFileInside(examplesRoot, candidate)) {
      return candidate;
    }
  }
  return null;
}

export function extractTemplateDeviceFromYaml(
  yaml: string,
  mode: TemplateRegistryEntryV1["mode"],
): string | undefined {
  if (mode === "research") return undefined;
  try {
    const parsed = parseSimpleYaml(yaml);
    const dev = parsed.device;
    if (typeof dev === "string" && dev.trim()) {
      return dev.trim().toLowerCase();
    }
  } catch {
    // Fall through if YAML snippet is partial; callers still validate separately.
  }
  return undefined;
}

function inferTemplateDeviceFromTags(entry: TemplateRegistryEntryV1): string | undefined {
  if (entry.mode === "research") return undefined;
  const lowerTags = new Set(entry.tags.map((t) => t.trim().toLowerCase()));
  for (const known of KNOWN_DEVICE_TAGS) {
    if (lowerTags.has(known)) return known;
  }
  return undefined;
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
  const repoRoot = opts.repoRoot ? resolve(opts.repoRoot) : DEFAULT_REPO_ROOT;
  const localVersion = opts.localVersion ?? THERMITE_VERSION;

  const cache = new Map<SystemRegistryKey, CacheEntry>();
  const yamlCache = new Map<string, YamlCacheEntry>();
  const deviceCache = new Map<string, string | undefined>();

  const getExamplesRoot = (): string => {
    const custom = opts.bundledPaths?.templates;
    if (typeof custom === "string" && custom.trim()) {
      return dirname(resolve(custom.trim()));
    }
    return join(repoRoot, "examples");
  };

  const loadBundled = async <K extends SystemRegistryKey>(
    key: K,
  ): Promise<SystemRegistryPayloadMap[K] | null> => {
    const filePath = resolveBundledRegistryPath(key, repoRoot, opts.bundledPaths);
    return readBundledRegistry(key, filePath);
  };

  const readVerifiedBundledTemplateYaml = async (
    entry: TemplateRegistryEntryV1,
  ): Promise<string | null> => {
    const filePath = resolveBundledTemplateYamlPath(getExamplesRoot(), entry);
    if (!filePath) return null;
    const bytes = await readFile(filePath);
    if (bytes.byteLength > MAX_TEMPLATE_YAML_BYTES) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Bundled template "${entry.id}" exceeds maximum size (${MAX_TEMPLATE_YAML_BYTES} bytes).`,
      );
    }
    const actualSha = createHash("sha256").update(bytes).digest("hex");
    if (actualSha !== entry.sha256) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Bundled template "${entry.id}" failed SHA-256 verification (expected ${entry.sha256}, got ${actualSha}).`,
      );
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Bundled template "${entry.id}" YAML is not valid UTF-8.`,
      );
    }
  };

  const resolveSettings = async (
    override?: SystemRegistriesSettings,
  ): Promise<SystemRegistriesSettings> => {
    const rawSettings = override ?? (opts.getSettings ? await opts.getSettings() : opts.settings);
    return resolveSystemRegistriesSettings(rawSettings);
  };

  const fetchRegistry = async <K extends SystemRegistryKey>(
    key: K,
    callOpts?: FetchRegistryOptions,
  ): Promise<RegistryFetchResult<SystemRegistryPayloadMap[K]>> => {
    const settings = await resolveSettings(callOpts?.settings);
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

    const headers: Record<string, string> = { accept: "application/json" };
    if (sameUrlCached?.etag) {
      headers["if-none-match"] = sameUrlCached.etag;
    }

    let fetched: SafePublicFetchResult;
    try {
      fetched = await fetchSafePublicHttps(entry.url, {
        method: "GET",
        headers,
        fetch: fetchFn,
        resolveHost,
        allowLoopback,
        maxRedirects: DEFAULT_PUBLIC_FETCH_MAX_REDIRECTS,
        timeoutMs,
        signal: callOpts?.signal,
      });
    } catch (err) {
      return fallback(errorMessage(err));
    }

    const res = fetched.response;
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
      const text = await readBoundedText(res, maxResponseBytes, "Registry response");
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

  const getTemplateYaml = async (
    entry: TemplateRegistryEntryV1,
    callOpts: FetchTemplateYamlOptions,
  ): Promise<TemplateYamlFetchResult> => {
    if (!TEMPLATE_ID_RE.test(entry.id)) {
      throw new ThermiteError("VALIDATION_ERROR", `Invalid template id "${entry.id}".`);
    }
    if (!SHA256_HEX_RE.test(entry.sha256)) {
      throw new ThermiteError("VALIDATION_ERROR", `Invalid template SHA-256 for "${entry.id}".`);
    }

    const settings = await resolveSettings(callOpts.settings);
    const active = isSystemRegistryActive(settings, "templates");

    if (!active || callOpts.registrySource !== "remote") {
      const yaml = await readVerifiedBundledTemplateYaml(entry);
      if (yaml === null) {
        throw new ThermiteError("NOT_FOUND", `Bundled YAML for template "${entry.id}" not found.`);
      }
      return {
        yaml,
        sha256: entry.sha256,
        source: "bundled",
      };
    }

    const nowMs = now();
    const cacheKey = `${entry.id}:${entry.sha256}`;
    const cached = yamlCache.get(cacheKey);
    if (cached && !callOpts.forceRefresh && nowMs < cached.expiresAtMs) {
      return {
        yaml: cached.yaml,
        sha256: entry.sha256,
        source: "cache",
        fetchedAtMs: cached.fetchedAtMs,
      };
    }

    const tryBundledFallback = async (reason: string): Promise<TemplateYamlFetchResult | null> => {
      const bundledReg = await loadBundled("templates");
      const bundledEntry = bundledReg?.templates.find((t) => t.id === entry.id);
      if (!bundledEntry) return null;
      const bundledYaml = await readVerifiedBundledTemplateYaml(bundledEntry);
      if (bundledYaml === null) return null;
      return {
        yaml: bundledYaml,
        sha256: bundledEntry.sha256,
        source: "bundled",
        stale: true,
        warning: reason,
      };
    };

    let fetched: SafePublicFetchResult;
    try {
      fetched = await fetchSafePublicHttps(entry.yamlUrl, {
        method: "GET",
        headers: { accept: "text/yaml, text/plain, */*" },
        fetch: fetchFn,
        resolveHost,
        allowLoopback,
        maxRedirects: DEFAULT_PUBLIC_FETCH_MAX_REDIRECTS,
        timeoutMs,
        signal: callOpts.signal,
      });
    } catch (err) {
      // Security / SSRF / redirect rejections must fail closed.
      if (isThermiteError(err) && err.code === "VALIDATION_ERROR") {
        throw err;
      }
      const reason = errorMessage(err);
      const fb = await tryBundledFallback(reason);
      if (fb) return fb;
      throw new ThermiteError(
        "SERVICE_UNAVAILABLE",
        `Failed to fetch template "${entry.id}" YAML: ${reason}`,
      );
    }

    const res = fetched.response;
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      const reason = `Template YAML request failed with HTTP ${res.status}.`;
      const fb = await tryBundledFallback(reason);
      if (fb) return fb;
      throw new ThermiteError(
        "SERVICE_UNAVAILABLE",
        `Failed to fetch template "${entry.id}" YAML: ${reason}`,
      );
    }

    const bytes = await readBoundedBytes(res, MAX_TEMPLATE_YAML_BYTES, "Template YAML");
    const actualSha = createHash("sha256").update(bytes).digest("hex");
    if (actualSha !== entry.sha256) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Template "${entry.id}" YAML failed SHA-256 verification (expected ${entry.sha256}, got ${actualSha}).`,
      );
    }
    let yaml: string;
    try {
      yaml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Template "${entry.id}" YAML is not valid UTF-8.`,
      );
    }
    yamlCache.set(cacheKey, {
      yaml,
      fetchedAtMs: nowMs,
      expiresAtMs: nowMs + cacheTtlMs,
    });
    return {
      yaml,
      sha256: actualSha,
      source: "remote",
      fetchedAtMs: nowMs,
    };
  };

  const resolveTemplateDevice = async (
    entry: TemplateRegistryEntryV1,
  ): Promise<string | undefined> => {
    if (entry.mode === "research") return undefined;
    const cacheKey = `${entry.id}:${entry.sha256}`;
    const cachedYaml = yamlCache.get(cacheKey);
    if (cachedYaml) {
      const dev = extractTemplateDeviceFromYaml(cachedYaml.yaml, entry.mode);
      if (dev) return dev;
    }
    if (deviceCache.has(cacheKey)) {
      return deviceCache.get(cacheKey);
    }
    let detected: string | undefined;
    const localPath = resolveBundledTemplateYamlPath(getExamplesRoot(), entry);
    if (localPath) {
      try {
        const bytes = await readFile(localPath);
        if (bytes.byteLength <= MAX_TEMPLATE_YAML_BYTES) {
          detected = extractTemplateDeviceFromYaml(bytes.toString("utf8"), entry.mode);
        }
      } catch {
        // Ignore read error when peeking device hint for summary listing.
      }
    }
    detected ??= inferTemplateDeviceFromTags(entry);
    deviceCache.set(cacheKey, detected);
    return detected;
  };

  return {
    fetch: fetchRegistry,
    getTemplates: (callOpts) => fetchRegistry("templates", callOpts),
    getPlugins: (callOpts) => fetchRegistry("plugins", callOpts),
    getBundledPlugins: () => loadBundled("plugins"),
    getUpdates: (callOpts) => fetchRegistry("updates", callOpts),
    getTemplateYaml,
    resolveTemplateDevice,
    clearCache: (key) => {
      if (key) {
        cache.delete(key);
        if (key === "templates") {
          yamlCache.clear();
          deviceCache.clear();
        }
      } else {
        cache.clear();
        yamlCache.clear();
        deviceCache.clear();
      }
    },
  };
}
