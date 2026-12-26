import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ThermiteError } from "@thermite/core/errors";
import { parseGitRemoteUrl, validateGitRef, validateSafeRepoUrl } from "@thermite/core/git";
import {
  type PluginHost,
  type PluginManifest,
  type PluginSql,
  parsePluginManifest,
} from "@thermite/core/plugin";
import type { GitCredentialStore } from "../git/credentials.ts";
import { isLoopbackGitHost, runGitWithAuth } from "../git/exec.ts";
import type { ResolveProviderHost } from "../providers/ssrf.ts";
import type { SecretsStore } from "../secrets.ts";
import {
  detectPluginRelativeImports,
  isBundledPluginSlug,
  loadPluginFromDisk,
  PLUGIN_SLUG_STRICT_RE,
  type PluginSlugMutex,
  resolveEffectivePluginDir,
  resolvePluginOverlayRoot,
  validateStagedPluginDir,
} from "./loader.ts";
import { MULTI_FILE_RESTART_NOTE } from "./updater.ts";

export const MAX_GIT_PLUGIN_FILES = 2_000;
export const MAX_GIT_PLUGIN_BYTES = 50 * 1024 * 1024;
export const GIT_PLUGIN_CLONE_TIMEOUT_MS = 60_000;

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

export type InstallPluginFromGitOptions = Readonly<{
  source: string;
  ref?: string;
  gitCredentialId?: string;
  dataDir: string;
  pluginsDir: string | null;
  bundledSlugs: ReadonlySet<string>;
  controlVersion: string;
  rawSettings: Readonly<Record<string, unknown>>;
  sql: PluginSql;
  secrets: SecretsStore;
  pluginHost?: PluginHost;
  pluginMutex: PluginSlugMutex;
  gitCredentialStore?: GitCredentialStore;
  allowLoopback?: boolean;
  resolveHost?: ResolveProviderHost;
  onLog?: (msg: string) => void;
}>;

export type GitPluginInstallOutcome = Readonly<{
  manifest: PluginManifest;
  commitSha: string;
  reloadedLive: boolean;
  restartRecommended: boolean;
  note?: string;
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

async function scanStagedPluginTree(rootDir: string): Promise<void> {
  let fileCount = 0;
  let totalBytes = 0;
  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    const entries = await readdir(dir);
    for (const name of entries) {
      const full = join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Refusing plugin repository containing symlink "${rel}".`,
        );
      }
      if (st.isDirectory()) {
        await walk(full, rel);
        continue;
      }
      if (!st.isFile()) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Refusing plugin repository containing unsupported file entry "${rel}".`,
        );
      }
      fileCount += 1;
      if (fileCount > MAX_GIT_PLUGIN_FILES) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Plugin repository exceeds maximum file count (${MAX_GIT_PLUGIN_FILES}).`,
        );
      }
      totalBytes += st.size;
      if (totalBytes > MAX_GIT_PLUGIN_BYTES) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Plugin repository exceeds maximum size (${Math.round(MAX_GIT_PLUGIN_BYTES / (1024 * 1024))} MiB).`,
        );
      }
    }
  };
  await walk(rootDir, "");
}

async function clonePluginRepository(opts: {
  remoteUrl: string;
  ref?: string;
  cloneDir: string;
  auth: Awaited<ReturnType<GitCredentialStore["resolveAuth"]>>;
  allowLoopback?: boolean;
  resolveHost?: ResolveProviderHost;
}): Promise<string> {
  const gitBase = {
    remoteUrl: opts.remoteUrl,
    auth: opts.auth,
    allowLoopback: opts.allowLoopback,
    resolveHost: opts.resolveHost,
    timeoutMs: GIT_PLUGIN_CLONE_TIMEOUT_MS,
  };

  const fetchRefIntoFreshRepo = async (targetRef: string): Promise<void> => {
    await rm(opts.cloneDir, { recursive: true, force: true });
    await mkdir(opts.cloneDir, { recursive: true, mode: 0o755 });
    await runGitWithAuth(["init", "--quiet"], {
      cwd: opts.cloneDir,
      timeoutMs: GIT_PLUGIN_CLONE_TIMEOUT_MS,
    });
    await runGitWithAuth(["fetch", "--depth", "1", "--no-tags", "--", opts.remoteUrl, targetRef], {
      ...gitBase,
      cwd: opts.cloneDir,
    });
    await runGitWithAuth(["checkout", "--quiet", "--detach", "FETCH_HEAD"], {
      cwd: opts.cloneDir,
      timeoutMs: GIT_PLUGIN_CLONE_TIMEOUT_MS,
    });
  };

  if (!opts.ref) {
    await runGitWithAuth(
      [
        "clone",
        "--depth",
        "1",
        "--no-tags",
        "--single-branch",
        "--",
        opts.remoteUrl,
        opts.cloneDir,
      ],
      gitBase,
    );
  } else if (FULL_SHA_RE.test(opts.ref)) {
    await fetchRefIntoFreshRepo(opts.ref);
  } else {
    try {
      await runGitWithAuth(
        [
          "clone",
          "--depth",
          "1",
          "--no-tags",
          "--single-branch",
          "--branch",
          opts.ref,
          "--",
          opts.remoteUrl,
          opts.cloneDir,
        ],
        gitBase,
      );
    } catch {
      await fetchRefIntoFreshRepo(opts.ref);
    }
  }

  const head = await runGitWithAuth(["rev-parse", "HEAD"], {
    cwd: opts.cloneDir,
    timeoutMs: GIT_PLUGIN_CLONE_TIMEOUT_MS,
  });
  return head.stdout.trim();
}

/**
 * Clones a plugin repository over HTTPS or SSH using Control's hardened Git executor and sealed
 * Git credentials, strips `.git`, validates `plugin.json` + `minThermite` + symlink/size bounds,
 * atomically swaps it into `${dataDir}/plugins/<slug>`, and loads it live into `pluginHost` with
 * full filesystem + host rollback on load error.
 */
export async function installPluginFromGit(
  opts: InstallPluginFromGitOptions,
): Promise<GitPluginInstallOutcome> {
  const remoteUrl = opts.source.trim();
  const safe = validateSafeRepoUrl(remoteUrl);
  if (!safe.ok) {
    throw new ThermiteError("VALIDATION_ERROR", safe.error);
  }
  const parsed = parseGitRemoteUrl(remoteUrl);
  if (!parsed || (parsed.transport !== "https" && parsed.transport !== "ssh")) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "Plugin Git install requires an HTTPS (https://...) or SSH (git@host:org/repo.git or ssh://...) repository URL.",
    );
  }
  if (
    parsed.transport === "https" &&
    parsed.origin?.startsWith("http://") &&
    !(opts.allowLoopback === true && isLoopbackGitHost(parsed.host))
  ) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "Refusing insecure http:// Git URL for plugin install; use https:// or SSH.",
    );
  }

  let validatedRef: string | undefined;
  if (opts.ref !== undefined && opts.ref.trim() !== "") {
    const checkedRef = validateGitRef(opts.ref);
    if (!checkedRef.ok) {
      throw new ThermiteError("VALIDATION_ERROR", checkedRef.error);
    }
    validatedRef = checkedRef.ref;
  }

  const explicitCredId = opts.gitCredentialId?.trim() || null;
  let auth: Awaited<ReturnType<GitCredentialStore["resolveAuth"]>> = null;
  if (explicitCredId) {
    if (!opts.gitCredentialStore) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "Git credential store is not configured on Control.",
      );
    }
    auth = await opts.gitCredentialStore.resolveAuth(remoteUrl, explicitCredId);
    if (!auth) {
      throw new ThermiteError("NOT_FOUND", `Git credential "${explicitCredId}" was not found.`);
    }
  } else if (opts.gitCredentialStore) {
    auth = await opts.gitCredentialStore.resolveAuth(remoteUrl, null);
  }

  const dataDirAbs = resolve(opts.dataDir);
  await ensureRealWritableDir(dataDirAbs, "data directory");
  const overlayRoot = resolvePluginOverlayRoot(dataDirAbs);
  if (!overlayRoot) {
    throw new ThermiteError("CONFLICT", "Writable plugin overlay directory is unavailable.");
  }
  await ensureRealWritableDir(overlayRoot, "plugin overlay directory");

  const nonce = randomBytes(6).toString("hex");
  const stageDir = join(overlayRoot, `.stage-git-${nonce}`);
  const cloneDir = join(stageDir, "repo");
  await mkdir(stageDir, { mode: 0o755 });

  try {
    const commitSha = await clonePluginRepository({
      remoteUrl,
      ref: validatedRef,
      cloneDir,
      auth,
      allowLoopback: opts.allowLoopback,
      resolveHost: opts.resolveHost,
    });

    await rm(join(cloneDir, ".git"), { recursive: true, force: true });
    await scanStagedPluginTree(cloneDir);

    const manifestPath = join(cloneDir, "plugin.json");
    const manifestStat = await lstat(manifestPath).catch(() => null);
    if (!manifestStat || manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "Cloned repository is missing a valid plugin.json at its root.",
      );
    }
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
    } catch {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "Cloned repository has invalid JSON in plugin.json.",
      );
    }
    const rawManifest = parsePluginManifest(parsedRaw);
    const slug = rawManifest.name;
    if (!PLUGIN_SLUG_STRICT_RE.test(slug)) {
      throw new ThermiteError("VALIDATION_ERROR", `Invalid plugin slug "${slug}" in plugin.json.`);
    }
    if (isBundledPluginSlug(slug, opts.bundledSlugs)) {
      throw new ThermiteError(
        "CONFLICT",
        `Bundled or core plugin "${slug}" cannot be installed or overridden from Git.`,
      );
    }

    const manifest = await validateStagedPluginDir(
      cloneDir,
      slug,
      rawManifest.version,
      opts.controlVersion,
    );

    return await opts.pluginMutex.withLock(slug, async () => {
      const prevEffective = await resolveEffectivePluginDir(slug, {
        pluginsDir: opts.pluginsDir,
        dataDir: dataDirAbs,
        bundledSlugs: opts.bundledSlugs,
      });
      const finalDir = join(overlayRoot, slug);
      const backupDir = join(overlayRoot, `.bak-${slug}-${nonce}`);
      let hadBackup = false;
      try {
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
          await rename(cloneDir, finalDir);
        } catch (swapErr) {
          if (hadBackup) {
            await rename(backupDir, finalDir).catch(() => {});
            hadBackup = false;
          }
          throw swapErr;
        }

        if (!opts.pluginHost) {
          if (hadBackup) {
            await rm(backupDir, { recursive: true, force: true }).catch(() => {});
            hadBackup = false;
          }
          return {
            manifest,
            commitSha,
            reloadedLive: false,
            restartRecommended: false,
          };
        }

        const multiFile = await detectPluginRelativeImports(finalDir, manifest);
        const wasLoaded = Boolean(opts.pluginHost.getPlugin(slug));
        let prevDbSettings: Record<string, unknown> = {};
        if (wasLoaded) {
          try {
            const prevRows = await opts.sql<{ settings: unknown }>`
              SELECT settings FROM thermite_plugins WHERE name = ${slug}
            `;
            const rawPrev = prevRows[0]?.settings;
            if (typeof rawPrev === "string") {
              const parsed = JSON.parse(rawPrev) as unknown;
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                prevDbSettings = parsed as Record<string, unknown>;
              }
            } else if (rawPrev && typeof rawPrev === "object" && !Array.isArray(rawPrev)) {
              prevDbSettings = rawPrev as Record<string, unknown>;
            }
          } catch {
            prevDbSettings = {};
          }
        }
        try {
          if (wasLoaded) {
            await opts.pluginHost.unload(slug);
          }
          await loadPluginFromDisk({
            pluginsDir: overlayRoot,
            slug,
            sql: opts.sql,
            secrets: opts.secrets,
            pluginHost: opts.pluginHost,
            settings: opts.rawSettings,
            onLog: opts.onLog,
            cacheBust: true,
          });
          if (hadBackup) {
            await rm(backupDir, { recursive: true, force: true }).catch(() => {});
            hadBackup = false;
          }
          const restartRecommended = wasLoaded && multiFile;
          return {
            manifest,
            commitSha,
            reloadedLive: true,
            restartRecommended,
            ...(restartRecommended ? { note: MULTI_FILE_RESTART_NOTE } : {}),
          };
        } catch (reloadErr) {
          if (opts.pluginHost.getPlugin(slug)) {
            await opts.pluginHost.unload(slug).catch(() => {});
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
              sql: opts.sql,
              secrets: opts.secrets,
              pluginHost: opts.pluginHost,
              settings: prevDbSettings,
              onLog: opts.onLog,
              cacheBust: true,
            }).catch(() => {});
          }
          throw reloadErr;
        }
      } finally {
        if (hadBackup) {
          await rm(backupDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    });
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}
