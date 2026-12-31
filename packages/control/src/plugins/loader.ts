import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { lstat, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
import { ThermiteError } from "@thermite/core/errors";
import {
  compareSemver,
  type PluginApi,
  type PluginHost,
  type PluginManifest,
  type PluginRoute,
  type PluginSetup,
  type PluginSql,
  parsePluginManifest,
  type SanitizedThemeCss,
  type ThemeMeta,
  unfit,
  validateAndSanitizeThemeCss,
} from "@thermite/core/plugin";
import { parseSemver } from "@thermite/core/registries";
import { createPluginSql } from "../record/index.ts";
import type { SecretsStore } from "../secrets.ts";

export const PLUGIN_SLUG_STRICT_RE = /^[a-z][a-z0-9-]{0,63}$/;
export const BUILTIN_BUNDLED_PLUGIN_SLUGS: ReadonlySet<string> = new Set([
  "git-sync",
  "nats",
  "dashboards",
  "notebooks",
  "thermy",
  "web",
]);
const FACTORY_EXPORT_RE = /^create[A-Z]\w*Plugin$/;
const PACKAGE_PREFIX = "@thermite/plugin-";
const STATIC_RELATIVE_IMPORT_RE =
  /(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?(?:[^'"\n;]*?\s+from\s+)?["'](\.\.?\/[^"']+)["']/m;
const DYNAMIC_RELATIVE_IMPORT_RE = /\bimport\s*\(\s*["'](\.\.?\/[^"']+)["']\s*\)/;

let esmReloadSeq = 0;

const CONTROL_RESOLVE_ANCHOR_URL = import.meta.url;
const registeredPluginRootUrls = new Set<string>();
let pluginResolveHookInstalled = false;

function isBarePackageSpecifier(specifier: string): boolean {
  return (
    specifier.length > 0 &&
    !specifier.startsWith(".") &&
    !specifier.startsWith("/") &&
    !specifier.includes(":")
  );
}

function isInsideRegisteredPluginRoot(parentURL: string | undefined): boolean {
  if (!parentURL) return false;
  for (const rootUrl of registeredPluginRootUrls) {
    if (parentURL.startsWith(rootUrl)) return true;
  }
  return false;
}

/**
 * Registers a scoped Node 22 `module.registerHooks` ESM resolve fallback so plugins loaded
 * from an external overlay directory (e.g. `${THERMITE_DATA_DIR}/plugins/<slug>`, outside
 * `/app/node_modules`) can still resolve Control-provided bare packages like `@thermite/core/*`
 * and `zod`.
 */
function registerPluginModuleResolutionRoot(pluginDir: string): void {
  const dirUrl = pathToFileURL(resolve(pluginDir)).href;
  registeredPluginRootUrls.add(dirUrl.endsWith("/") ? dirUrl : `${dirUrl}/`);
  if (pluginResolveHookInstalled) return;
  pluginResolveHookInstalled = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        const code =
          err && typeof err === "object" && "code" in err
            ? (err as { code?: unknown }).code
            : undefined;
        if (
          code === "ERR_MODULE_NOT_FOUND" &&
          isBarePackageSpecifier(specifier) &&
          isInsideRegisteredPluginRoot(context.parentURL)
        ) {
          return nextResolve(specifier, { ...context, parentURL: CONTROL_RESOLVE_ANCHOR_URL });
        }
        throw err;
      }
    },
  });
}

export type PluginSlugMutex = Readonly<{
  withLock<T>(slug: string, fn: () => Promise<T>): Promise<T>;
}>;

export function createPluginSlugMutex(): PluginSlugMutex {
  const tails = new Map<string, Promise<void>>();
  return {
    async withLock<T>(slug: string, fn: () => Promise<T>): Promise<T> {
      const prev = tails.get(slug) ?? Promise.resolve();
      let release!: () => void;
      const next = new Promise<void>((resolveRelease) => {
        release = resolveRelease;
      });
      const chained = prev.then(() => next);
      tails.set(slug, chained);
      await prev;
      try {
        return await fn();
      } finally {
        release();
        if (tails.get(slug) === chained) {
          tails.delete(slug);
        }
      }
    },
  };
}

export function isBundledPluginSlug(
  slug: string,
  extraBundledSlugs?: ReadonlySet<string> | readonly string[],
): boolean {
  if (BUILTIN_BUNDLED_PLUGIN_SLUGS.has(slug)) return true;
  if (!extraBundledSlugs) return false;
  return "has" in extraBundledSlugs
    ? extraBundledSlugs.has(slug)
    : extraBundledSlugs.includes(slug);
}

/**
 * Checks `minThermite` compatibility against Control's version, matching `runtime.ts`
 * (prerelease Control like `1.0.0-alpha.0` satisfies non-prerelease `minThermite: "1.0.0"`).
 */
export function isMinThermiteCompatible(
  minThermite: string | undefined,
  controlVersion: string,
): boolean {
  if (!minThermite) return true;
  const parsedMin = parseSemver(minThermite);
  const parsedCtl = parseSemver(controlVersion);
  if (!parsedMin || !parsedCtl) return true;
  const targetVer =
    parsedMin.prerelease.length === 0
      ? `${parsedCtl.major}.${parsedCtl.minor}.${parsedCtl.patch}`
      : parsedCtl.raw;
  return compareSemver(parsedMin.raw, targetVer) <= 0;
}

export type LoadPluginFromDiskOptions = Readonly<{
  pluginsDir: string;
  slug: string;
  sql: PluginSql;
  secrets: SecretsStore;
  pluginHost: PluginHost;
  settings?: Readonly<Record<string, unknown>>;
  onLog?: (msg: string) => void;
  cacheBust?: boolean;
}>;

export type ResolveEffectivePluginDirOptions = Readonly<{
  pluginsDir?: string | null;
  dataDir?: string | null;
  bundledSlugs?: ReadonlySet<string> | readonly string[];
}>;

export type EffectivePluginDirResult = Readonly<{
  slug: string;
  source: "overlay" | "bundled";
  pluginsRoot: string;
  pluginDir: string;
  manifest: PluginManifest;
  bundledDir?: string;
  bundledManifest?: PluginManifest;
  overlayDir?: string;
  overlayManifest?: PluginManifest;
}>;

export type LoadedThemeMeta = Readonly<{
  cssEntry: string;
  hash: string;
  theme?: ThemeMeta;
}>;

export type LoadedUiAssetMeta = Readonly<{
  uiEntry: string;
  hash: string;
  routePath: string;
}>;

export type CachedUiAssetOptions = Readonly<{
  filePath?: string | URL;
  content?: string | Uint8Array;
  fallbackContent?: string;
  contentType?: string;
  extraHeaders?: Readonly<Record<string, string>>;
  minCompressBytes?: number;
}>;

export type MountPluginUiAssetOptions = CachedUiAssetOptions &
  Readonly<{
    pluginName?: string;
    routePath?: string;
  }>;

export type CachedUiAssetHandle = Readonly<{
  hash: string;
  etag: string;
  rawBytes: number;
  handler: PluginRoute;
}>;

export type LoadedPluginSummary = Readonly<{
  name: string;
  version: string;
  description: string;
  cssEntry?: string;
  theme?: ThemeMeta;
}>;

const MIN_PLUGIN_ASSET_COMPRESS_BYTES = 1024;
const themeRouteMeta = new WeakMap<PluginRoute, LoadedThemeMeta>();
const uiAssetRouteMeta = new WeakMap<PluginRoute, LoadedUiAssetMeta>();
const pluginUiAssetHashes = new Map<string, string>();

function negotiateAssetEncoding(acceptEncoding: string | undefined): "br" | "gzip" | null {
  if (!acceptEncoding) return null;
  let brQ = -1;
  let gzipQ = -1;
  for (const part of acceptEncoding.split(",")) {
    const segs = part.trim().split(";");
    const token = segs[0]?.trim().toLowerCase();
    if (token !== "br" && token !== "gzip") continue;
    let q = 1;
    for (let i = 1; i < segs.length; i += 1) {
      const m = /^q\s*=\s*([0-9.]+)$/i.exec(segs[i]?.trim() ?? "");
      if (m?.[1] !== undefined) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (token === "br") brQ = Math.max(brQ, q);
    else gzipQ = Math.max(gzipQ, q);
  }
  if (brQ > 0 && brQ >= gzipQ) return "br";
  if (gzipQ > 0) return "gzip";
  return null;
}

function assetEtagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  for (const part of ifNoneMatch.split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (token === "*" || token === etag || token === `W/${etag}`) return true;
  }
  return false;
}

function precompressAssetBuffer(
  raw: Buffer,
  minBytes: number,
): Readonly<{ br?: Buffer; gzip?: Buffer }> {
  if (raw.byteLength < minBytes) return {};
  const br = brotliCompressSync(raw, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
    },
  });
  const gzip = gzipSync(raw, { level: 6 });
  return {
    ...(br.byteLength < raw.byteLength ? { br } : {}),
    ...(gzip.byteLength < raw.byteLength ? { gzip } : {}),
  };
}

/**
 * Loads a plugin browser asset once into memory, hashes it (SHA-256 12-char), pre-compresses
 * `br` (q=4) and `gzip` (level=6) variants, and returns a zero-disk-I/O `PluginRoute` handler
 * serving immutable responses when `?v=<hash>` matches and `no-cache` + `ETag`/`304` otherwise.
 */
export async function createCachedUiAssetHandler(
  opts: CachedUiAssetOptions,
): Promise<CachedUiAssetHandle> {
  let raw: Buffer;
  if (opts.content !== undefined) {
    raw =
      typeof opts.content === "string"
        ? Buffer.from(opts.content, "utf8")
        : Buffer.from(opts.content.buffer, opts.content.byteOffset, opts.content.byteLength);
  } else if (opts.filePath !== undefined) {
    try {
      raw = await readFile(opts.filePath);
    } catch (err) {
      if (opts.fallbackContent !== undefined) {
        raw = Buffer.from(opts.fallbackContent, "utf8");
      } else {
        throw err;
      }
    }
  } else if (opts.fallbackContent !== undefined) {
    raw = Buffer.from(opts.fallbackContent, "utf8");
  } else {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "createCachedUiAssetHandler requires content, filePath, or fallbackContent.",
    );
  }

  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 12);
  const etag = `"${hash}"`;
  const contentType = opts.contentType ?? "text/javascript; charset=utf-8";
  const minCompressBytes = opts.minCompressBytes ?? MIN_PLUGIN_ASSET_COMPRESS_BYTES;
  const compressed = precompressAssetBuffer(raw, minCompressBytes);
  const extraHeaders = opts.extraHeaders ?? {};

  const handler: PluginRoute = (req) => {
    const versioned = req.query.v === hash;
    const cacheControl = versioned ? "public, max-age=31536000, immutable" : "no-cache";
    if (assetEtagMatches(req.headers["if-none-match"], etag)) {
      return {
        status: 304,
        headers: {
          ...extraHeaders,
          etag,
          "cache-control": cacheControl,
          vary: "Accept-Encoding",
          "x-content-type-options": "nosniff",
        },
        body: "",
      };
    }
    const enc = negotiateAssetEncoding(req.headers["accept-encoding"]);
    const body =
      enc === "br" && compressed.br
        ? compressed.br
        : enc === "gzip" && compressed.gzip
          ? compressed.gzip
          : raw;
    const contentEncoding =
      body === compressed.br ? "br" : body === compressed.gzip ? "gzip" : undefined;
    return {
      status: 200,
      headers: {
        ...extraHeaders,
        "content-type": contentType,
        "content-length": String(body.byteLength),
        "x-content-type-options": "nosniff",
        etag,
        "cache-control": cacheControl,
        vary: "Accept-Encoding",
        ...(contentEncoding ? { "content-encoding": contentEncoding } : {}),
      },
      body,
    };
  };

  return { hash, etag, rawBytes: raw.byteLength, handler };
}

/**
 * Mounts a public cached static UI asset route (default `GET /ui.js`) on a `PluginApi`,
 * recording its content hash in both the per-route `WeakMap` and plugin-name hash registry.
 */
export async function mountPluginUiAssetRoute(
  api: PluginApi,
  opts: MountPluginUiAssetOptions,
): Promise<LoadedUiAssetMeta> {
  const routePath = opts.routePath ?? "/ui.js";
  const handle = await createCachedUiAssetHandler(opts);
  const pluginName = opts.pluginName?.trim();
  const uiEntry = pluginName
    ? `/v1/plugins/${pluginName}${routePath}?v=${handle.hash}`
    : `${routePath}?v=${handle.hash}`;
  const meta: LoadedUiAssetMeta = { uiEntry, hash: handle.hash, routePath };
  uiAssetRouteMeta.set(handle.handler, meta);
  if (pluginName) {
    pluginUiAssetHashes.set(pluginName, handle.hash);
  }
  api.route("GET", routePath, handle.handler, { auth: "public" });
  return meta;
}

export function getLoadedPluginUiAssetMeta(
  pluginHost: PluginHost | undefined,
  pluginName: string,
  routePath = "/ui.js",
): LoadedUiAssetMeta | null {
  if (!pluginHost) return null;
  const ep = pluginHost.routes.get(`GET /v1/plugins/${pluginName}${routePath}`);
  if (!ep) return null;
  return uiAssetRouteMeta.get(ep.handler) ?? null;
}

export function getPluginUiAssetHash(
  pluginName: string,
  pluginHost?: PluginHost,
  routePath = "/ui.js",
): string | undefined {
  if (pluginHost) {
    return getLoadedPluginUiAssetMeta(pluginHost, pluginName, routePath)?.hash;
  }
  return pluginUiAssetHashes.get(pluginName);
}

export function getLoadedPluginUiEntry(
  pluginHost: PluginHost | undefined,
  pluginName: string,
  routePath = "/ui.js",
): string | undefined {
  return getLoadedPluginUiAssetMeta(pluginHost, pluginName, routePath)?.uiEntry;
}

export function getLoadedPluginThemeMeta(
  pluginHost: PluginHost | undefined,
  pluginName: string,
): LoadedThemeMeta | null {
  if (!pluginHost) return null;
  const ep = pluginHost.routes.get(`GET /v1/plugins/${pluginName}/theme.css`);
  if (!ep) return null;
  const stored = themeRouteMeta.get(ep.handler);
  if (stored) return stored;
  const manifest = pluginHost.getPlugin(pluginName);
  const theme = manifest?.extensions["com.usethermite"].theme;
  return {
    cssEntry: `/v1/plugins/${pluginName}/theme.css`,
    hash: "",
    ...(theme ? { theme } : {}),
  };
}

export function getLoadedPluginCssEntry(
  pluginHost: PluginHost | undefined,
  pluginName: string,
): string | undefined {
  return getLoadedPluginThemeMeta(pluginHost, pluginName)?.cssEntry;
}

type PluginDefCandidate = {
  manifest?: unknown;
  setup: PluginSetup;
};

function isDirSync(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFileSync(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

function isPluginDef(val: unknown): val is PluginDefCandidate {
  return (
    val !== null &&
    typeof val === "object" &&
    typeof (val as Record<string, unknown>).setup === "function"
  );
}

function toPluginStringSettings(raw?: Readonly<Record<string, unknown>>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const [key, val] of Object.entries(raw)) {
    if (val === undefined || val === null) continue;
    out[key] = typeof val === "string" ? val : JSON.stringify(val);
  }
  return out;
}

/**
 * Returns the set of setting names declared `secret: true` in a plugin manifest.
 */
export function getManifestSecretSettingKeys(
  manifest: PluginManifest | null | undefined,
): ReadonlySet<string> {
  const settings = manifest?.extensions["com.usethermite"].settings;
  if (!settings || settings.length === 0) return new Set();
  const keys = new Set<string>();
  for (const item of settings) {
    if (item.secret === true) keys.add(item.name);
  }
  return keys;
}

export type PartitionedPluginSettings = Readonly<{
  publicSettings: Record<string, unknown>;
  secretEntries: readonly (readonly [string, string | null])[];
  hadSecretKeys: boolean;
}>;

/**
 * Splits plugin settings into non-secret `publicSettings` (safe for `thermite_plugins.settings`
 * and `t.settings`) and `secret: true` manifest entries to seal into `t.secrets`.
 * Blank strings or `null` clear the sealed secret (`null`) without leaving plaintext behind.
 */
export function partitionPluginSecretSettings(
  manifest: PluginManifest | null | undefined,
  settings?: Readonly<Record<string, unknown>>,
): PartitionedPluginSettings {
  const secretKeys = getManifestSecretSettingKeys(manifest);
  const publicSettings: Record<string, unknown> = {};
  const secretEntries: Array<readonly [string, string | null]> = [];
  let hadSecretKeys = false;
  if (!settings) return { publicSettings, secretEntries, hadSecretKeys };
  for (const [key, val] of Object.entries(settings)) {
    if (val === undefined) continue;
    if (secretKeys.has(key)) {
      hadSecretKeys = true;
      if (val === null) {
        secretEntries.push([key, null]);
      } else {
        const strVal = typeof val === "string" ? val : JSON.stringify(val);
        secretEntries.push([key, strVal.trim() === "" ? null : strVal]);
      }
    } else {
      publicSettings[key] = val;
    }
  }
  return { publicSettings, secretEntries, hadSecretKeys };
}

export type SealPluginSettingsResult = Readonly<{
  publicSettings: Record<string, unknown>;
  sealedKeys: readonly string[];
  clearedKeys: readonly string[];
  hadSecretKeys: boolean;
  previousSecrets: ReadonlyMap<string, string | null>;
}>;

/**
 * Seals any `secret: true` manifest settings into the plugin's AES-256-GCM `t.secrets` store
 * and returns stripped non-secret `publicSettings` plus prior secret snapshots for rollback.
 */
export async function sealAndStripPluginSecretSettings(
  opts: Readonly<{
    manifest: PluginManifest;
    settings?: Readonly<Record<string, unknown>>;
    secrets: SecretsStore;
  }>,
): Promise<SealPluginSettingsResult> {
  const { publicSettings, secretEntries, hadSecretKeys } = partitionPluginSecretSettings(
    opts.manifest,
    opts.settings,
  );
  const sealedKeys: string[] = [];
  const clearedKeys: string[] = [];
  const previousSecrets = new Map<string, string | null>();
  if (secretEntries.length > 0) {
    const pluginSecrets = opts.secrets.forPlugin(opts.manifest.name);
    for (const [key, val] of secretEntries) {
      previousSecrets.set(key, await pluginSecrets.get(key));
      await pluginSecrets.set(key, val);
      if (val === null) clearedKeys.push(key);
      else sealedKeys.push(key);
    }
  }
  return { publicSettings, sealedKeys, clearedKeys, hadSecretKeys, previousSecrets };
}

export async function restorePluginSecrets(
  opts: Readonly<{
    pluginName: string;
    secrets: SecretsStore;
    previousSecrets: ReadonlyMap<string, string | null>;
  }>,
): Promise<void> {
  if (opts.previousSecrets.size === 0) return;
  const pluginSecrets = opts.secrets.forPlugin(opts.pluginName);
  for (const [key, prev] of opts.previousSecrets) {
    await pluginSecrets.set(key, prev);
  }
}

export async function scrubPlaintextPluginSettingsRow(
  sql: PluginSql,
  pluginName: string,
  publicSettings: Readonly<Record<string, unknown>>,
): Promise<void> {
  await sql`
    UPDATE thermite_plugins
    SET settings = ${JSON.stringify(publicSettings)}::jsonb
    WHERE name = ${pluginName}
  `.catch((err: unknown) => {
    const code =
      err && typeof err === "object" && "code" in err
        ? (err as { code?: unknown }).code
        : undefined;
    if (code !== "42P01") throw err;
  });
}

function resolveInside(rootDir: string, relPath: string, label: string): string {
  const base = resolve(rootDir);
  const full = resolve(base, relPath);
  if (full === base || !full.startsWith(`${base}${sep}`)) {
    throw new ThermiteError("VALIDATION_ERROR", `${label} escapes plugin root.`);
  }
  return full;
}

const UNEXPANDED_COMPOSE_DEFAULT_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*:-([^}]*)\}$/;

export function parseEnablePluginsEnv(raw?: string): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  // podman-compose 1.3.0 passes unexpanded "${VAR:-default}" literally when VAR is absent from .env.
  const unwrapped = UNEXPANDED_COMPOSE_DEFAULT_RE.exec(trimmed)?.[1] ?? trimmed;
  const seen = new Set<string>();
  for (const part of unwrapped.split(",")) {
    const slug = part.trim();
    if (PLUGIN_SLUG_STRICT_RE.test(slug)) seen.add(slug);
  }
  return [...seen];
}

export function derivePluginSlugFromSource(source: string): string | null {
  const trimmed = source.trim();
  const stripped = trimmed.startsWith(PACKAGE_PREFIX)
    ? trimmed.slice(PACKAGE_PREFIX.length)
    : trimmed;
  return PLUGIN_SLUG_STRICT_RE.test(stripped) ? stripped : null;
}

export function resolvePluginsDir(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const explicitTrimmed = explicit?.trim();
  if (explicitTrimmed) {
    const dir = resolve(explicitTrimmed);
    return isDirSync(dir) ? dir : null;
  }
  const envTrimmed = env.THERMITE_PLUGINS_DIR?.trim();
  if (envTrimmed) {
    const dir = resolve(envTrimmed);
    return isDirSync(dir) ? dir : null;
  }
  const repoDefault = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../plugins");
  return isDirSync(repoDefault) ? repoDefault : null;
}

export function resolvePluginOverlayRoot(dataDir?: string | null): string | null {
  const trimmed = dataDir?.trim();
  if (!trimmed) return null;
  return join(resolve(trimmed), "plugins");
}

async function isNonSymlinkDir(dirPath: string): Promise<boolean> {
  const st = await lstat(dirPath).catch(() => null);
  return Boolean(st && !st.isSymbolicLink() && st.isDirectory());
}

/**
 * Shared effective plugin directory resolver used across boot, enable, install, list, update,
 * and uninstall cleanup:
 * - Overlay lives at `${THERMITE_DATA_DIR}/plugins/<slug>`.
 * - NEVER overlays `BUNDLED_PLUGINS` (`git-sync`, `nats`, `dashboards`, or `bundledSlugs`).
 * - Chooses overlay over `${pluginsDir}/<slug>` ONLY when `overlayVersion >= bundledVersion`.
 */
export async function resolveEffectivePluginDir(
  slug: string,
  opts: ResolveEffectivePluginDirOptions,
): Promise<EffectivePluginDirResult | null> {
  if (!PLUGIN_SLUG_STRICT_RE.test(slug)) return null;
  if (isBundledPluginSlug(slug, opts.bundledSlugs)) return null;

  let bundledManifest: PluginManifest | null = null;
  let bundledDir: string | undefined;
  if (opts.pluginsDir) {
    try {
      const candidate = resolveInside(opts.pluginsDir, slug, "Plugin directory");
      bundledManifest = await readLocalPluginManifest(opts.pluginsDir, slug).catch(() => null);
      if (bundledManifest) bundledDir = candidate;
    } catch {
      bundledManifest = null;
    }
  }

  let overlayManifest: PluginManifest | null = null;
  let overlayDir: string | undefined;
  const overlayRoot = resolvePluginOverlayRoot(opts.dataDir);
  if (overlayRoot && (await isNonSymlinkDir(overlayRoot))) {
    try {
      const candidate = resolveInside(overlayRoot, slug, "Plugin overlay directory");
      if (await isNonSymlinkDir(candidate)) {
        overlayManifest = await readLocalPluginManifest(overlayRoot, slug).catch(() => null);
        if (overlayManifest) overlayDir = candidate;
      }
    } catch {
      overlayManifest = null;
    }
  }

  if (
    overlayManifest &&
    overlayDir &&
    overlayRoot &&
    bundledManifest &&
    bundledDir &&
    opts.pluginsDir
  ) {
    if (compareSemver(overlayManifest.version, bundledManifest.version) >= 0) {
      return {
        slug,
        source: "overlay",
        pluginsRoot: overlayRoot,
        pluginDir: overlayDir,
        manifest: overlayManifest,
        bundledDir,
        bundledManifest,
        overlayDir,
        overlayManifest,
      };
    }
    return {
      slug,
      source: "bundled",
      pluginsRoot: opts.pluginsDir,
      pluginDir: bundledDir,
      manifest: bundledManifest,
      bundledDir,
      bundledManifest,
      overlayDir,
      overlayManifest,
    };
  }

  if (overlayManifest && overlayDir && overlayRoot) {
    return {
      slug,
      source: "overlay",
      pluginsRoot: overlayRoot,
      pluginDir: overlayDir,
      manifest: overlayManifest,
      overlayDir,
      overlayManifest,
    };
  }

  if (bundledManifest && bundledDir && opts.pluginsDir) {
    return {
      slug,
      source: "bundled",
      pluginsRoot: opts.pluginsDir,
      pluginDir: bundledDir,
      manifest: bundledManifest,
      bundledDir,
      bundledManifest,
    };
  }

  return null;
}

export async function removePluginOverlay(
  dataDir: string | null | undefined,
  slug: string,
): Promise<boolean> {
  if (!PLUGIN_SLUG_STRICT_RE.test(slug) || isBundledPluginSlug(slug)) return false;
  const overlayRoot = resolvePluginOverlayRoot(dataDir);
  if (!overlayRoot) return false;
  const rootStat = await lstat(overlayRoot).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
  const target = resolveInside(overlayRoot, slug, "Plugin overlay directory");
  const targetStat = await lstat(target).catch(() => null);
  if (!targetStat) return false;
  await rm(target, { recursive: true, force: true });
  return true;
}

/**
 * Detects whether a JS/TS plugin entry module has relative ESM imports (`./` or `../`), which
 * stay cached in Node's ESM graph across query-busted entry reloads and therefore warrant an
 * honest `restartRecommended: true` signal after live reload.
 */
export async function detectPluginRelativeImports(
  pluginDir: string,
  manifest: PluginManifest,
): Promise<boolean> {
  const entryPath = resolveOptionalEntryPath(pluginDir, manifest);
  if (!entryPath) return false;
  const source = await readFile(entryPath, "utf8");
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return STATIC_RELATIVE_IMPORT_RE.test(stripped) || DYNAMIC_RELATIVE_IMPORT_RE.test(stripped);
}

/**
 * Validates a staged plugin directory before swapping it into the writable overlay:
 * checks `plugin.json` schema, slug/version match, `minThermite` compatibility, and readable
 * entry/CSS assets.
 */
export async function validateStagedPluginDir(
  pluginDir: string,
  expectedSlug: string,
  expectedVersion: string,
  controlVersion: string,
): Promise<PluginManifest> {
  if (!PLUGIN_SLUG_STRICT_RE.test(expectedSlug)) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid plugin slug "${expectedSlug}".`);
  }
  const manifestPath = join(pluginDir, "plugin.json");
  const st = await lstat(manifestPath).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Staged plugin "${expectedSlug}" is missing plugin.json.`,
    );
  }
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
  } catch {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Staged plugin "${expectedSlug}" has invalid JSON in plugin.json.`,
    );
  }
  const manifest = parsePluginManifest(parsedRaw);
  if (manifest.name !== expectedSlug) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Staged plugin manifest name "${manifest.name}" does not match "${expectedSlug}".`,
    );
  }
  if (manifest.version !== expectedVersion) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Staged plugin manifest version "${manifest.version}" does not match expected "${expectedVersion}".`,
    );
  }
  const ext = manifest.extensions["com.usethermite"];
  if (!isMinThermiteCompatible(ext.minThermite, controlVersion)) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Plugin "${expectedSlug}" ${manifest.version} requires Thermite >= ${ext.minThermite} (Control is ${controlVersion}).`,
    );
  }
  const hostCompareVer = controlVersion.replace(/-.+$/, "");
  const bad = unfit(manifest, null, hostCompareVer);
  if (bad) {
    throw new ThermiteError("VALIDATION_ERROR", bad.reason, bad);
  }
  resolveOptionalEntryPath(pluginDir, manifest);
  if (ext.css) {
    await readAndSanitizePluginCss(pluginDir, ext.css, manifest.name);
  }
  return manifest;
}

export function hasLocalPluginManifest(pluginsDir: string, slug: string): boolean {
  if (!PLUGIN_SLUG_STRICT_RE.test(slug)) return false;
  try {
    const pluginDir = resolveInside(pluginsDir, slug, "Plugin directory");
    return isFileSync(join(pluginDir, "plugin.json"));
  } catch {
    return false;
  }
}

export async function readLocalPluginManifest(
  pluginsDir: string,
  slug: string,
): Promise<PluginManifest | null> {
  if (!PLUGIN_SLUG_STRICT_RE.test(slug)) return null;
  const pluginDir = resolveInside(pluginsDir, slug, "Plugin directory");
  const manifestPath = join(pluginDir, "plugin.json");
  if (!isFileSync(manifestPath)) return null;
  const parsed = parsePluginManifest(JSON.parse(await readFile(manifestPath, "utf8")) as unknown);
  if (parsed.name !== slug) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Plugin manifest name "${parsed.name}" does not match directory "${slug}".`,
    );
  }
  return parsed;
}

function resolveOptionalEntryPath(pluginDir: string, manifest: PluginManifest): string | null {
  const ext = manifest.extensions["com.usethermite"];
  const candidates: string[] = [];
  if (ext.control) {
    candidates.push(resolveInside(pluginDir, ext.control, "Plugin control entry"));
  }
  candidates.push(join(pluginDir, "src", "index.ts"), join(pluginDir, "dist", "index.js"));
  for (const cand of candidates) {
    if (isFileSync(cand)) return cand;
  }
  if (ext.control || !ext.css) {
    throw new ThermiteError(
      "NOT_FOUND",
      `Plugin "${manifest.name}" has no readable entry module (src/index.ts or dist/index.js).`,
    );
  }
  return null;
}

async function readAndSanitizePluginCss(
  pluginDir: string,
  cssRel: string,
  pluginName: string,
): Promise<Readonly<{ sanitized: SanitizedThemeCss; cssEntry: string }>> {
  const cssPath = resolveInside(pluginDir, cssRel, "Plugin CSS file");
  if (!isFileSync(cssPath)) {
    throw new ThermiteError(
      "NOT_FOUND",
      `Plugin "${pluginName}" CSS file "${cssRel}" was not found.`,
    );
  }
  const rawCss = await readFile(cssPath, "utf8");
  const sanitized = validateAndSanitizeThemeCss(rawCss, pluginName);
  return {
    sanitized,
    cssEntry: `/v1/plugins/${pluginName}/theme.css?v=${sanitized.hash}`,
  };
}

function mountThemeCssRoute(
  api: PluginApi,
  sanitized: SanitizedThemeCss,
  cssEntry: string,
  theme?: ThemeMeta,
): void {
  const etag = `"${sanitized.hash}"`;
  const raw = Buffer.from(sanitized.css, "utf8");
  const compressed = precompressAssetBuffer(raw, MIN_PLUGIN_ASSET_COMPRESS_BYTES);
  const handler: PluginRoute = (req) => {
    const versioned = req.query.v === sanitized.hash;
    const cacheControl = versioned ? "public, max-age=31536000, immutable" : "no-cache";
    if (assetEtagMatches(req.headers["if-none-match"], etag)) {
      const headers: Record<string, string> = {
        etag,
        "cache-control": cacheControl,
        vary: "Accept-Encoding",
        "x-content-type-options": "nosniff",
      };
      return { status: 304, headers, body: "" };
    }
    const enc = negotiateAssetEncoding(req.headers["accept-encoding"]);
    const body =
      enc === "br" && compressed.br
        ? compressed.br
        : enc === "gzip" && compressed.gzip
          ? compressed.gzip
          : raw;
    const contentEncoding =
      body === compressed.br ? "br" : body === compressed.gzip ? "gzip" : undefined;
    const headers: Record<string, string> = {
      "content-type": "text/css; charset=utf-8",
      "content-length": String(body.byteLength),
      "x-content-type-options": "nosniff",
      etag,
      "cache-control": cacheControl,
      vary: "Accept-Encoding",
      ...(contentEncoding ? { "content-encoding": contentEncoding } : {}),
    };
    return { status: 200, headers, body };
  };
  themeRouteMeta.set(handler, {
    cssEntry,
    hash: sanitized.hash,
    ...(theme ? { theme } : {}),
  });
  api.route("GET", "/theme.css", handler, { auth: "public" });
}

function resolvePluginDefinition(
  mod: Record<string, unknown>,
  slug: string,
  diskManifest: PluginManifest,
): { manifest: PluginManifest; setup: PluginSetup } {
  const tryFactory = (fn: unknown): PluginDefCandidate | null => {
    if (typeof fn !== "function") return null;
    const out = (fn as (opts?: Record<string, unknown>) => unknown)({});
    return isPluginDef(out) ? out : null;
  };

  let candidate: PluginDefCandidate | null = null;
  if (typeof mod.default === "function") {
    candidate = tryFactory(mod.default);
  } else if (isPluginDef(mod.default)) {
    candidate = mod.default;
  }
  if (!candidate && typeof mod.createPlugin === "function") {
    candidate = tryFactory(mod.createPlugin);
  }
  if (!candidate) {
    for (const key of Object.keys(mod).sort()) {
      if (!FACTORY_EXPORT_RE.test(key)) continue;
      const got = tryFactory(mod[key]);
      if (got) {
        candidate = got;
        break;
      }
    }
  }
  if (!candidate && typeof mod.setup === "function") {
    candidate = { manifest: mod.manifest ?? diskManifest, setup: mod.setup as PluginSetup };
  }
  if (!candidate) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Plugin "${slug}" does not export a recognized plugin factory or setup function.`,
    );
  }
  const manifest = candidate.manifest ? parsePluginManifest(candidate.manifest) : diskManifest;
  if (manifest.name !== slug) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Loaded plugin manifest name "${manifest.name}" does not match "${slug}".`,
    );
  }
  return { manifest, setup: candidate.setup };
}

export async function loadPluginFromDisk(
  opts: LoadPluginFromDiskOptions,
): Promise<LoadedPluginSummary> {
  const { pluginsDir, slug, sql, secrets, pluginHost, settings, onLog } = opts;
  if (!PLUGIN_SLUG_STRICT_RE.test(slug)) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid plugin slug "${slug}".`);
  }
  const pluginDir = resolveInside(pluginsDir, slug, "Plugin directory");
  const diskManifest = await readLocalPluginManifest(pluginsDir, slug);
  if (!diskManifest) {
    throw new ThermiteError("NOT_FOUND", `Plugin manifest not found for "${slug}".`);
  }

  const diskExt = diskManifest.extensions["com.usethermite"];
  const entryPath = resolveOptionalEntryPath(pluginDir, diskManifest);

  // CSS-only plugin fast path: validate/sanitize CSS, skip JS import & createPluginSql (0 DB schemas).
  if (!entryPath && diskExt.css) {
    const { sanitized, cssEntry } = await readAndSanitizePluginCss(
      pluginDir,
      diskExt.css,
      diskManifest.name,
    );
    const theme = diskExt.theme;
    const log = onLog
      ? (...parts: unknown[]) =>
          onLog(`[plugin:${diskManifest.name}] ${parts.map(String).join(" ")}`)
      : undefined;
    await pluginHost.load({
      manifest: diskManifest,
      setup: (t) => {
        mountThemeCssRoute(t, sanitized, cssEntry, theme);
      },
      ...(log ? { log } : {}),
    });
    return {
      name: diskManifest.name,
      version: diskManifest.version,
      description: diskManifest.description,
      cssEntry,
      ...(theme ? { theme } : {}),
    };
  }

  registerPluginModuleResolutionRoot(pluginDir);
  const baseHref = pathToFileURL(entryPath as string).href;
  const importUrl =
    opts.cacheBust !== false
      ? `${baseHref}?v=${encodeURIComponent(diskManifest.version)}&rev=${++esmReloadSeq}`
      : baseHref;
  const mod = (await import(importUrl)) as Record<string, unknown>;
  const { manifest, setup: baseSetup } = resolvePluginDefinition(mod, slug, diskManifest);
  const manifestExt = manifest.extensions["com.usethermite"];
  const cssRel = manifestExt.css ?? diskExt.css;
  const theme = manifestExt.theme ?? diskExt.theme;
  const themeAsset = cssRel
    ? await readAndSanitizePluginCss(pluginDir, cssRel, manifest.name)
    : null;

  const setup: PluginSetup = themeAsset
    ? (t) => {
        mountThemeCssRoute(t, themeAsset.sanitized, themeAsset.cssEntry, theme);
        return baseSetup(t);
      }
    : baseSetup;

  const sealed = await sealAndStripPluginSecretSettings({
    manifest,
    settings,
    secrets,
  });
  // `database: false` leaves `sql` out, so the host's rejecting stub stands in: never the core handle.
  const skipDatabase = manifestExt.database === false || diskExt.database === false;
  const pluginSql = skipDatabase
    ? undefined
    : sql.begin && sql.unsafe
      ? await createPluginSql(sql, manifest.name)
      : sql;
  const pluginSecrets = secrets.forPlugin(manifest.name);
  const pluginSettings = toPluginStringSettings(sealed.publicSettings);
  const log = onLog
    ? (...parts: unknown[]) => onLog(`[plugin:${manifest.name}] ${parts.map(String).join(" ")}`)
    : undefined;

  const beforeJudges = new Set(pluginHost.judges.keys());
  try {
    await pluginHost.load({
      manifest,
      setup,
      ...(pluginSql ? { sql: pluginSql } : {}),
      secrets: pluginSecrets,
      settings: pluginSettings,
      ...(log ? { log } : {}),
    });
  } catch (loadErr) {
    await restorePluginSecrets({
      pluginName: manifest.name,
      secrets,
      previousSecrets: sealed.previousSecrets,
    }).catch(() => {});
    throw loadErr;
  }

  if (sealed.hadSecretKeys) {
    await scrubPlaintextPluginSettingsRow(sql, manifest.name, sealed.publicSettings);
  }

  await verifyRegisteredJudges(pluginHost, beforeJudges, log);

  return {
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    ...(themeAsset ? { cssEntry: themeAsset.cssEntry } : {}),
    ...(theme ? { theme } : {}),
  };
}

/**
 * Verifies any JudgePlugin registered during plugin load/enable via `calibrateAA()` (REQ-099).
 * Judges whose `calibrateAA()` fails or throws remain `verified: false` (fail-closed).
 */
export async function verifyRegisteredJudges(
  pluginHost: PluginHost,
  previouslyRegisteredIds: ReadonlySet<string>,
  log?: (...parts: unknown[]) => void,
): Promise<readonly string[]> {
  const verifiedIds: string[] = [];
  for (const judgeId of pluginHost.judges.keys()) {
    if (previouslyRegisteredIds.has(judgeId)) continue;
    try {
      const report = await pluginHost.verifyJudge(judgeId);
      if (report.ok) {
        verifiedIds.push(judgeId);
        log?.(
          `verified judge "${judgeId}" (${report.judgeVersion}, samples=${report.sampleCount})`,
        );
      } else {
        log?.(
          `judge "${judgeId}" failed calibrateAA() (${report.detail ?? "ok=false"}); staying unverified`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log?.(`judge "${judgeId}" calibrateAA() threw (${msg}); staying unverified`);
    }
  }
  return verifiedIds;
}
