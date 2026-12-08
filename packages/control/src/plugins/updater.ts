import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ThermiteError } from "@thermite/core/errors";
import type { PluginHost, PluginManifest, PluginSql } from "@thermite/core/plugin";
import { SHA256_HEX_RE } from "@thermite/core/registries";
import {
  DEFAULT_PUBLIC_FETCH_MAX_REDIRECTS,
  fetchSafePublicHttps,
  type ResolveProviderHost,
  readBoundedBytes,
} from "../providers/ssrf.ts";
import type { SecretsStore } from "../secrets.ts";
import {
  detectPluginRelativeImports,
  type EffectivePluginDirResult,
  loadPluginFromDisk,
  resolveEffectivePluginDir,
  resolvePluginOverlayRoot,
  validateStagedPluginDir,
} from "./loader.ts";
import {
  extractSafeTarGz,
  MAX_TAR_ENTRIES,
  MAX_TAR_UNCOMPRESSED_BYTES,
  resolveExtractedPluginRoot,
} from "./tar.ts";

export const MAX_PLUGIN_TARBALL_BYTES = 20 * 1024 * 1024;
export const PLUGIN_TARBALL_TIMEOUT_MS = 30_000;

export const MULTI_FILE_RESTART_NOTE =
  "Plugin files were updated and the entry module reloaded, but this multi-file plugin imports relative sub-modules that stay cached in Node ESM. Restart Thermite Control to apply all sub-module changes cleanly.";

export type PluginInPlaceUpdateOutcome = Readonly<{
  manifest: PluginManifest;
  reloadedLive: boolean;
  restartRecommended: boolean;
  note?: string;
  cssEntry?: string;
  sha256?: string;
}>;

export type RemotePluginUpdateOptions = Readonly<{
  slug: string;
  expectedVersion: string;
  tarballUrl: string;
  expectedSha256: string;
  dataDir: string;
  pluginsDir: string | null;
  bundledSlugs: ReadonlySet<string>;
  controlVersion: string;
  wasEnabled: boolean;
  rawSettings: Readonly<Record<string, unknown>>;
  sql: PluginSql;
  secrets: SecretsStore;
  pluginHost?: PluginHost;
  fetch?: typeof fetch;
  resolveHost?: ResolveProviderHost;
  allowLoopback: boolean;
  onLog?: (msg: string) => void;
}>;

export type LocalPluginUpdateOptions = Readonly<{
  slug: string;
  effective: EffectivePluginDirResult;
  prevEffective?: EffectivePluginDirResult | null;
  controlVersion: string;
  wasEnabled: boolean;
  rawSettings: Readonly<Record<string, unknown>>;
  sql: PluginSql;
  secrets: SecretsStore;
  pluginHost?: PluginHost;
  onLog?: (msg: string) => void;
}>;

async function ensureRealWritableDir(dirPath: string, label: string): Promise<void> {
  const existing = await lstat(dirPath).catch(() => null);
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new ThermiteError("VALIDATION_ERROR", `Refusing symlinked ${label}.`);
    }
    if (!existing.isDirectory()) {
      throw new ThermiteError("VALIDATION_ERROR", `${label} is not a directory.`);
    }
    return;
  }
  await mkdir(dirPath, { recursive: true, mode: 0o755 });
  const created = await lstat(dirPath);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new ThermiteError("VALIDATION_ERROR", `Refusing symlinked ${label}.`);
  }
}

/**
 * Downloads, SHA-256-verifies (BEFORE decompression), safely extracts via streaming `tar.ts`,
 * validates `plugin.json` + `minThermite`, atomically swaps into `${dataDir}/plugins/<slug>`,
 * and live-reloads (with full filesystem + PluginHost rollback on reload failure).
 * Disabled plugins are updated on disk ONLY (`reloadedLive: false`, zero runtime load).
 */
export async function applyRemotePluginUpdate(
  opts: RemotePluginUpdateOptions,
): Promise<PluginInPlaceUpdateOutcome> {
  const {
    slug,
    expectedVersion,
    tarballUrl,
    expectedSha256,
    dataDir,
    pluginsDir,
    bundledSlugs,
    controlVersion,
    wasEnabled,
    rawSettings,
    sql,
    secrets,
    pluginHost,
    fetch: fetchFn,
    resolveHost,
    allowLoopback,
    onLog,
  } = opts;

  if (!SHA256_HEX_RE.test(expectedSha256)) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Plugin "${slug}" update requires a valid 64-hex SHA-256 digest.`,
    );
  }

  const fetched = await fetchSafePublicHttps(tarballUrl, {
    method: "GET",
    headers: { accept: "application/gzip, application/octet-stream, */*" },
    ...(fetchFn ? { fetch: fetchFn } : {}),
    ...(resolveHost ? { resolveHost } : {}),
    allowLoopback,
    maxRedirects: DEFAULT_PUBLIC_FETCH_MAX_REDIRECTS,
    timeoutMs: PLUGIN_TARBALL_TIMEOUT_MS,
  });

  if (!fetched.response.ok) {
    await fetched.response.body?.cancel().catch(() => undefined);
    throw new ThermiteError(
      "SERVICE_UNAVAILABLE",
      `Plugin "${slug}" tarball download failed with HTTP ${fetched.response.status}.`,
    );
  }

  const tarballBytes = await readBoundedBytes(
    fetched.response,
    MAX_PLUGIN_TARBALL_BYTES,
    `Plugin "${slug}" tarball`,
  );

  // Mandatory SHA-256 verification BEFORE decompression / tar parsing.
  const actualSha = createHash("sha256").update(tarballBytes).digest("hex");
  if (actualSha !== expectedSha256) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Plugin "${slug}" tarball failed SHA-256 verification (expected ${expectedSha256}, got ${actualSha}).`,
    );
  }

  const dataDirAbs = resolve(dataDir);
  await ensureRealWritableDir(dataDirAbs, "data directory");
  const overlayRoot = resolvePluginOverlayRoot(dataDirAbs);
  if (!overlayRoot) {
    throw new ThermiteError("CONFLICT", "Writable plugin overlay directory is unavailable.");
  }
  await ensureRealWritableDir(overlayRoot, "plugin overlay directory");

  const prevEffective = await resolveEffectivePluginDir(slug, {
    pluginsDir,
    dataDir: dataDirAbs,
    bundledSlugs,
  });

  const nonce = randomBytes(6).toString("hex");
  const stageDir = join(overlayRoot, `.stage-${slug}-${nonce}`);
  const finalDir = join(overlayRoot, slug);
  const backupDir = join(overlayRoot, `.bak-${slug}-${nonce}`);
  await mkdir(stageDir, { mode: 0o755 });

  let hadBackup = false;
  try {
    await extractSafeTarGz(tarballBytes, stageDir, {
      maxUncompressedBytes: MAX_TAR_UNCOMPRESSED_BYTES,
      maxEntries: MAX_TAR_ENTRIES,
    });
    const extractedRoot = await resolveExtractedPluginRoot(stageDir);
    const manifest = await validateStagedPluginDir(
      extractedRoot,
      slug,
      expectedVersion,
      controlVersion,
    );

    const existingFinal = await lstat(finalDir).catch(() => null);
    if (existingFinal?.isSymbolicLink()) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Refusing symlinked plugin overlay path for "${slug}".`,
      );
    }
    if (existingFinal) {
      await rename(finalDir, backupDir);
      hadBackup = true;
    }

    try {
      await rename(extractedRoot, finalDir);
    } catch (swapErr) {
      if (hadBackup) {
        await rename(backupDir, finalDir).catch(() => {});
        hadBackup = false;
      }
      throw swapErr;
    }

    if (!wasEnabled || !pluginHost) {
      if (hadBackup) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => {});
        hadBackup = false;
      }
      return {
        manifest,
        sha256: actualSha,
        reloadedLive: false,
        restartRecommended: false,
        ...(!wasEnabled
          ? { note: "Updated on disk while disabled. Enable the plugin to load the new version." }
          : {}),
      };
    }

    const multiFile = await detectPluginRelativeImports(finalDir, manifest);
    const wasLoaded = Boolean(pluginHost.getPlugin(slug));
    try {
      if (wasLoaded) {
        await pluginHost.unload(slug);
      }
      const loaded = await loadPluginFromDisk({
        pluginsDir: overlayRoot,
        slug,
        sql,
        secrets,
        pluginHost,
        settings: rawSettings,
        onLog,
        cacheBust: true,
      });
      if (hadBackup) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => {});
        hadBackup = false;
      }
      return {
        manifest,
        sha256: actualSha,
        reloadedLive: true,
        restartRecommended: multiFile,
        ...(multiFile ? { note: MULTI_FILE_RESTART_NOTE } : {}),
        ...(loaded.cssEntry ? { cssEntry: loaded.cssEntry } : {}),
      };
    } catch (reloadErr) {
      // Atomic rollback of both overlay directory and PluginHost state.
      if (pluginHost.getPlugin(slug)) {
        await pluginHost.unload(slug).catch(() => {});
      }
      await rm(finalDir, { recursive: true, force: true }).catch(() => {});
      if (hadBackup) {
        await rename(backupDir, finalDir).catch(() => {});
        hadBackup = false;
      }
      if (wasLoaded && prevEffective) {
        await loadPluginFromDisk({
          pluginsDir: prevEffective.pluginsRoot,
          slug,
          sql,
          secrets,
          pluginHost,
          settings: rawSettings,
          onLog,
          cacheBust: true,
        }).catch(() => {});
      }
      throw reloadErr;
    }
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    if (hadBackup) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Applies a local/bundled on-disk plugin upgrade (zero network fetches).
 * Preserves disabled state (never loads into `pluginHost` if `wasEnabled === false`).
 */
export async function applyLocalPluginUpdate(
  opts: LocalPluginUpdateOptions,
): Promise<PluginInPlaceUpdateOutcome> {
  const {
    slug,
    effective,
    controlVersion,
    wasEnabled,
    rawSettings,
    sql,
    secrets,
    pluginHost,
    onLog,
  } = opts;
  const manifest = await validateStagedPluginDir(
    effective.pluginDir,
    slug,
    effective.manifest.version,
    controlVersion,
  );
  if (!wasEnabled || !pluginHost) {
    return {
      manifest,
      reloadedLive: false,
      restartRecommended: false,
      ...(!wasEnabled
        ? { note: "Updated on disk while disabled. Enable the plugin to load the new version." }
        : {}),
    };
  }
  const multiFile = await detectPluginRelativeImports(effective.pluginDir, manifest);
  const wasLoaded = Boolean(pluginHost.getPlugin(slug));
  try {
    if (wasLoaded) {
      await pluginHost.unload(slug);
    }
    const loaded = await loadPluginFromDisk({
      pluginsDir: effective.pluginsRoot,
      slug,
      sql,
      secrets,
      pluginHost,
      settings: rawSettings,
      onLog,
      cacheBust: true,
    });
    return {
      manifest,
      reloadedLive: true,
      restartRecommended: multiFile,
      ...(multiFile ? { note: MULTI_FILE_RESTART_NOTE } : {}),
      ...(loaded.cssEntry ? { cssEntry: loaded.cssEntry } : {}),
    };
  } catch (reloadErr) {
    if (pluginHost.getPlugin(slug)) {
      await pluginHost.unload(slug).catch(() => {});
    }
    if (wasLoaded && opts.prevEffective && opts.prevEffective.pluginDir !== effective.pluginDir) {
      await loadPluginFromDisk({
        pluginsDir: opts.prevEffective.pluginsRoot,
        slug,
        sql,
        secrets,
        pluginHost,
        settings: rawSettings,
        onLog,
        cacheBust: true,
      }).catch(() => {});
    }
    throw reloadErr;
  }
}
