#!/usr/bin/env node
// @ts-check
// Deterministic generator and CI anti-break gate for Thermite v1 public system registries:
//   - Templates: examples/registry.json <-> docs/_site/public/examples/registry.json (+ synced YAML)
//   - Plugins:   plugins/registry.json  <-> docs/_site/public/plugins/registry.json
//   - Releases:  docs/_site/public/releases.json
//   - Headers:   docs/_site/public/_headers
//
// Usage:
//   node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/generate-registries.mjs
//   node --experimental-strip-types scripts/generate-registries.mjs --check
//   node --experimental-strip-types scripts/generate-registries.mjs --check --root /path/to/repo

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { PluginManifestSchema } from "@thermite/core/plugin";
import {
  CommercialPluginsCatalogV1Schema,
  DEFAULT_SYSTEM_REGISTRIES,
  PluginsRegistryV1Schema,
  ReleasesRegistryV1Schema,
  TemplatesRegistryV1Schema,
} from "@thermite/core/registries";

/** @typedef {import("@thermite/core/plugin").PluginManifest} PluginManifest */
/** @typedef {import("@thermite/core/registries").PluginRegistryEntryV1} PluginRegistryEntryV1 */
/** @typedef {import("@thermite/core/registries").PluginsRegistryV1} PluginsRegistryV1 */
/** @typedef {import("@thermite/core/registries").ReleaseRegistryEntryV1} ReleaseRegistryEntryV1 */
/** @typedef {import("@thermite/core/registries").ReleasesRegistryV1} ReleasesRegistryV1 */
/** @typedef {import("@thermite/core/registries").TemplateRegistryEntryV1} TemplateRegistryEntryV1 */
/** @typedef {import("@thermite/core/registries").TemplatesRegistryV1} TemplatesRegistryV1 */

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = resolve(dirname(SCRIPT_PATH), "..");

export const SITE_ORIGIN = "https://usethermite.com";
export const SITE_PUBLIC_DIR_REL = "docs/_site/public";
export const HEADERS_REL = `${SITE_PUBLIC_DIR_REL}/_headers`;

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const OCI_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const BIOME_LINE_WIDTH = 100;

/** Static Git-mode tags are banned by locked Decision #7 / §3.6 (live Git preflight decides mode). */
const FORBIDDEN_GIT_MODE_TAGS = new Set([
  "remote_push",
  "internal_mirror",
  "internal_managed",
  "requires_fork",
  "read_only_mirror",
  "readonly_mirror",
]);

/**
 * Deterministic ASCII/codepoint sort comparator (locale-independent).
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Normalizes a tag string to check for forbidden static Git-mode labels.
 * @param {string} raw
 * @returns {string}
 */
function normalizeTagToken(raw) {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "_");
}

/**
 * Checks whether a value is a JSON primitive.
 * @param {unknown} value
 * @returns {boolean}
 */
function isJsonPrimitive(value) {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

/**
 * Formats a JSON value deterministically matching Biome's JSON rules (2-space indent, 100-col
 * line width where short primitive arrays collapse onto one line, trailing newline).
 * @param {unknown} value
 * @param {number} indentLevel
 * @param {number} inlinePrefixLen
 * @param {boolean} hasTrailingComma
 * @returns {string}
 */
function formatJsonNode(value, indentLevel, inlinePrefixLen, hasTrailingComma) {
  if (isJsonPrimitive(value)) {
    return JSON.stringify(value);
  }
  const indent = "  ".repeat(indentLevel);
  const childIndent = "  ".repeat(indentLevel + 1);

  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (value.every(isJsonPrimitive)) {
      const singleLine = `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
      const totalWidth = inlinePrefixLen + singleLine.length + (hasTrailingComma ? 1 : 0);
      if (totalWidth <= BIOME_LINE_WIDTH) {
        return singleLine;
      }
    }
    const items = value.map((item, idx) => {
      const comma = idx < value.length - 1;
      const rendered = formatJsonNode(item, indentLevel + 1, childIndent.length, comma);
      return `${childIndent}${rendered}`;
    });
    return `[\n${items.join(",\n")}\n${indent}]`;
  }

  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return "{}";
    const lines = entries.map(([key, val], idx) => {
      const comma = idx < entries.length - 1;
      const keyPrefix = `${childIndent}${JSON.stringify(key)}: `;
      const rendered = formatJsonNode(val, indentLevel + 1, keyPrefix.length, comma);
      return `${keyPrefix}${rendered}`;
    });
    return `{\n${lines.join(",\n")}\n${indent}}`;
  }

  return "null";
}

/**
 * Serializes a JSON document cleanly with a trailing newline matching Biome formatting.
 * @param {unknown} value
 * @returns {string}
 */
export function formatBiomeJson(value) {
  return `${formatJsonNode(value, 0, 0, false)}\n`;
}

/**
 * Safely parses an existing JSON file if present; returns null when missing or invalid.
 * @param {string} filePath
 * @returns {Record<string, unknown> | null}
 */
function tryReadJsonObject(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? /** @type {Record<string, unknown>} */ (parsed)
      : null;
  } catch {
    return null;
  }
}

/**
 * Preserves existing ISO-8601 UTC `generatedAt` timestamp when the semantic content has not
 * changed, preventing timestamp churn across deterministic `--check` runs.
 * @param {readonly string[]} candidatePaths
 * @param {string} compareKey
 * @param {unknown} nextContent
 * @param {string} fallbackIso
 * @returns {string}
 */
function resolveStableGeneratedAt(candidatePaths, compareKey, nextContent, fallbackIso) {
  const nextCanonical = JSON.stringify(nextContent);
  for (const path of candidatePaths) {
    const existing = tryReadJsonObject(path);
    if (!existing) continue;
    const rawTs = existing.generatedAt;
    if (typeof rawTs !== "string" || !ISO_UTC_RE.test(rawTs)) continue;
    if (JSON.stringify(existing[compareKey]) === nextCanonical) {
      return rawTs;
    }
  }
  return fallbackIso;
}

/**
 * Computes lowercase SHA-256 hex digest for a Buffer.
 * @param {Buffer} buf
 * @returns {string}
 */
function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Deduplicates an array of non-empty strings while preserving order.
 * @param {readonly string[]} items
 * @returns {string[]}
 */
function dedupeStrings(items) {
  /** @type {string[]} */
  const out = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const raw of items) {
    const s = raw.trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/**
 * Reads sorted subdirectory names inside `dir`.
 * @param {string} dir
 * @returns {string[]}
 */
function listSubdirs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort(compareAscii);
}

/**
 * Validates and builds the Templates Registry from `examples/<domain>/<slug>/`.
 * @param {string} rootDir
 * @param {string} nowIso
 * @returns {{
 *   payload: TemplatesRegistryV1;
 *   json: string;
 *   yamlSyncFiles: Array<{ relSitePath: string; sourceRelPath: string; bytes: Buffer; sha256: string }>;
 * }}
 */
export function buildTemplatesRegistry(rootDir, nowIso) {
  const examplesRoot = join(rootDir, "examples");
  if (!existsSync(examplesRoot) || !statSync(examplesRoot).isDirectory()) {
    throw new Error(`Missing examples/ directory at ${examplesRoot}`);
  }

  /** @type {TemplateRegistryEntryV1[]} */
  const templates = [];
  /** @type {Array<{ relSitePath: string; sourceRelPath: string; bytes: Buffer; sha256: string }>} */
  const yamlSyncFiles = [];
  /** @type {Set<string>} */
  const seenIds = new Set();

  for (const domain of listSubdirs(examplesRoot)) {
    const domainDir = join(examplesRoot, domain);
    for (const slug of listSubdirs(domainDir)) {
      const templateDir = join(domainDir, slug);
      const sourceRelPath = `examples/${domain}/${slug}/thermite.yaml`;
      const yamlPath = join(templateDir, "thermite.yaml");
      const metaPath = join(templateDir, "metadata.json");

      if (!existsSync(yamlPath)) {
        throw new Error(`Template directory examples/${domain}/${slug} is missing thermite.yaml`);
      }
      if (!existsSync(metaPath)) {
        throw new Error(`Template directory examples/${domain}/${slug} is missing metadata.json`);
      }

      const yamlBytes = readFileSync(yamlPath);
      const yamlText = yamlBytes.toString("utf8");
      const parsedYaml = parseCampaignYaml(yamlText, { strict: true });
      if (!parsedYaml.valid || !parsedYaml.manifest) {
        throw new Error(
          `Invalid campaign YAML at ${sourceRelPath}: ${parsedYaml.errors.join("; ")}`,
        );
      }

      /** @type {unknown} */
      let rawMeta;
      try {
        rawMeta = JSON.parse(readFileSync(metaPath, "utf8"));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Invalid JSON in examples/${domain}/${slug}/metadata.json: ${msg}`);
      }
      if (!rawMeta || typeof rawMeta !== "object" || Array.isArray(rawMeta)) {
        throw new Error(`examples/${domain}/${slug}/metadata.json must be a JSON object`);
      }
      const meta = /** @type {Record<string, unknown>} */ (rawMeta);

      if (Object.hasOwn(meta, "gitMode") || Object.hasOwn(meta, "git_mode")) {
        throw new Error(
          `examples/${domain}/${slug}/metadata.json must not declare static gitMode/git_mode (live Git preflight determines Git mode)`,
        );
      }

      const id = typeof meta.id === "string" ? meta.id.trim() : "";
      if (!id || !TEMPLATE_ID_RE.test(id)) {
        throw new Error(
          `examples/${domain}/${slug}/metadata.json has invalid id "${String(meta.id)}" (expected lowercase slug)`,
        );
      }
      if (seenIds.has(id)) {
        throw new Error(`Duplicate template id "${id}" at examples/${domain}/${slug}`);
      }
      seenIds.add(id);

      const name = typeof meta.name === "string" ? meta.name.trim() : "";
      if (!name) {
        throw new Error(`examples/${domain}/${slug}/metadata.json is missing non-empty "name"`);
      }
      const summary = typeof meta.summary === "string" ? meta.summary.trim() : "";
      if (!summary) {
        throw new Error(`examples/${domain}/${slug}/metadata.json is missing non-empty "summary"`);
      }

      if (
        !Array.isArray(meta.categories) ||
        meta.categories.length === 0 ||
        !meta.categories.every((c) => typeof c === "string" && c.trim().length > 0)
      ) {
        throw new Error(
          `examples/${domain}/${slug}/metadata.json must define a non-empty string array "categories"`,
        );
      }
      if (
        !Array.isArray(meta.tags) ||
        !meta.tags.every((t) => typeof t === "string" && t.trim().length > 0)
      ) {
        throw new Error(
          `examples/${domain}/${slug}/metadata.json must define a string array "tags"`,
        );
      }

      if (meta.mode !== undefined && meta.mode !== parsedYaml.manifest.mode) {
        throw new Error(
          `examples/${domain}/${slug}/metadata.json mode "${String(meta.mode)}" disagrees with thermite.yaml mode "${parsedYaml.manifest.mode}"`,
        );
      }

      const categories = dedupeStrings(/** @type {string[]} */ (meta.categories));
      const tags = dedupeStrings(/** @type {string[]} */ (meta.tags));
      for (const label of [...tags, ...categories]) {
        if (FORBIDDEN_GIT_MODE_TAGS.has(normalizeTagToken(label))) {
          throw new Error(
            `examples/${domain}/${slug}/metadata.json contains forbidden static Git-mode tag "${label}" (Decision #7)`,
          );
        }
      }

      const digest = sha256Hex(yamlBytes);
      const relSitePath = `${SITE_PUBLIC_DIR_REL}/examples/${domain}/${slug}/thermite.yaml`;
      const yamlUrl = `${SITE_ORIGIN}/examples/${domain}/${slug}/thermite.yaml`;

      templates.push({
        id,
        name,
        mode: parsedYaml.manifest.mode,
        categories,
        tags,
        summary,
        yamlUrl,
        sha256: digest,
      });
      yamlSyncFiles.push({
        relSitePath,
        sourceRelPath,
        bytes: yamlBytes,
        sha256: digest,
      });
    }
  }

  if (templates.length === 0) {
    throw new Error("No starter templates found under examples/<domain>/<slug>/thermite.yaml");
  }

  templates.sort((a, b) => compareAscii(a.id, b.id));
  yamlSyncFiles.sort((a, b) => compareAscii(a.relSitePath, b.relSitePath));

  const generatedAt = resolveStableGeneratedAt(
    [
      join(rootDir, SITE_PUBLIC_DIR_REL, "examples/registry.json"),
      join(rootDir, "examples/registry.json"),
    ],
    "templates",
    templates,
    nowIso,
  );

  const payload = TemplatesRegistryV1Schema.parse({
    schemaVersion: 1,
    generatedAt,
    templates,
  });

  return {
    payload,
    json: formatBiomeJson(payload),
    yamlSyncFiles,
  };
}

/**
 * Infers a deterministic category aligned with `PLUGIN_CATEGORIES` when a plugin manifest
 * does not explicitly declare `extensions["com.usethermite"].category`.
 * @param {string} name
 * @param {PluginManifest["extensions"]["com.usethermite"]} ext
 * @returns {string | undefined}
 */
function inferPluginCategory(name, ext) {
  if (ext.category) return ext.category;
  if (ext.theme !== undefined || name.startsWith("theme-")) return "theme";
  if (name.startsWith("compute-")) return "compute";
  if (name.startsWith("device-")) return "device";
  if (name.startsWith("knowledge-")) return "knowledge";
  if (name.startsWith("net-") || name.startsWith("p2p-")) return "networking";
  if (name === "machinelearning-models") return "artifacts";
  if (name === "git-sync") return "sync";
  if (name === "nats" || name === "dashboards") return "observability";
  if (name.startsWith("judge-")) return "judge";
  return undefined;
}

/**
 * Validates and builds the Plugins Registry from `plugins/*` and bundled control plugins.
 * @param {string} rootDir
 * @param {string} nowIso
 * @returns {{ payload: PluginsRegistryV1; json: string }}
 */
export function buildPluginsRegistry(rootDir, nowIso) {
  // Validate plugin-breaks.json if present in the repo.
  const breaksPath = join(rootDir, "packages/core/src/plugin/plugin-breaks.json");
  if (existsSync(breaksPath)) {
    /** @type {unknown} */
    let breaksRaw;
    try {
      breaksRaw = JSON.parse(readFileSync(breaksPath, "utf8"));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid JSON in packages/core/src/plugin/plugin-breaks.json: ${msg}`);
    }
    if (
      !breaksRaw ||
      typeof breaksRaw !== "object" ||
      Array.isArray(breaksRaw) ||
      typeof (/** @type {Record<string, unknown>} */ (breaksRaw).version) !== "string" ||
      !Array.isArray(/** @type {Record<string, unknown>} */ (breaksRaw).breaks)
    ) {
      throw new Error(
        "packages/core/src/plugin/plugin-breaks.json must contain { version: string, breaks: [] }",
      );
    }
  }

  /** @type {Array<{ dir: string; repoPath: string; bundled: boolean }>} */
  const sources = [];

  const externalRoot = join(rootDir, "plugins");
  for (const dirName of listSubdirs(externalRoot)) {
    sources.push({
      dir: join(externalRoot, dirName),
      repoPath: `plugins/${dirName}`,
      bundled: false,
    });
  }

  const bundledRoot = join(rootDir, "packages/control/src/plugins");
  for (const dirName of listSubdirs(bundledRoot)) {
    const candidate = join(bundledRoot, dirName);
    if (!existsSync(join(candidate, "plugin.json"))) continue;
    sources.push({
      dir: candidate,
      repoPath: `packages/control/src/plugins/${dirName}`,
      bundled: true,
    });
  }

  /** @type {PluginRegistryEntryV1[]} */
  const plugins = [];
  /** @type {Set<string>} */
  const seenNames = new Set();

  for (const source of sources) {
    const manifestPath = join(source.dir, "plugin.json");
    if (!existsSync(manifestPath)) {
      throw new Error(`Plugin directory ${source.repoPath} is missing plugin.json`);
    }
    /** @type {unknown} */
    let rawManifest;
    try {
      rawManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid JSON in ${source.repoPath}/plugin.json: ${msg}`);
    }
    const parsedManifest = PluginManifestSchema.safeParse(rawManifest);
    if (!parsedManifest.success) {
      const issues = parsedManifest.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      throw new Error(`Invalid plugin manifest at ${source.repoPath}/plugin.json: ${issues}`);
    }
    const manifest = parsedManifest.data;
    if (seenNames.has(manifest.name)) {
      throw new Error(`Duplicate plugin name "${manifest.name}" at ${source.repoPath}`);
    }
    seenNames.add(manifest.name);

    const pkgJsonPath = join(source.dir, "package.json");
    const pkg = tryReadJsonObject(pkgJsonPath);
    if (pkg && typeof pkg.version === "string" && pkg.version !== manifest.version) {
      throw new Error(
        `Version mismatch in ${source.repoPath}: plugin.json has "${manifest.version}" but package.json has "${pkg.version}"`,
      );
    }

    const version = manifest.version || (pkg && typeof pkg.version === "string" ? pkg.version : "");
    const description =
      manifest.description || (pkg && typeof pkg.description === "string" ? pkg.description : "");
    const license =
      manifest.license ?? (pkg && typeof pkg.license === "string" ? pkg.license : undefined);

    const ext = manifest.extensions["com.usethermite"];
    const category = inferPluginCategory(manifest.name, ext);
    const provides = ext.provides ? dedupeStrings(ext.provides) : [];
    const needs = ext.needs ? Object.keys(ext.needs).sort(compareAscii) : [];
    const uiSlotsRaw = [
      ...(ext.uiSlots ?? []),
      ...(typeof ext.ui === "object" && ext.ui !== null && Array.isArray(ext.ui.slots)
        ? ext.ui.slots
        : []),
    ];
    const uiSlots = dedupeStrings(uiSlotsRaw);
    const defaultEnabled = ext.defaultEnabled ?? source.bundled;

    /** @type {PluginRegistryEntryV1} */
    const entry = {
      name: manifest.name,
      version,
      description,
      ...(license !== undefined ? { license } : {}),
      bundled: source.bundled,
      ...(source.bundled && ext.core === true ? { core: true } : {}),
      ...(category !== undefined ? { category } : {}),
      provides,
      needs,
      minThermite: ext.minThermite,
      defaultEnabled,
      uiSlots,
      repoPath: source.repoPath,
    };
    plugins.push(entry);
  }

  for (const requiredBundled of ["git-sync", "nats", "dashboards", "notebooks", "web"]) {
    const found = plugins.find((p) => p.name === requiredBundled && p.bundled);
    if (!found) {
      throw new Error(
        `Required bundled plugin "${requiredBundled}" not found under packages/control/src/plugins/`,
      );
    }
  }

  const commercialCatalogPath = join(rootDir, "plugins/commercial.json");
  if (existsSync(commercialCatalogPath)) {
    /** @type {unknown} */
    let rawCommercial;
    try {
      rawCommercial = JSON.parse(readFileSync(commercialCatalogPath, "utf8"));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid JSON in plugins/commercial.json: ${msg}`);
    }
    const parsedCommercial = CommercialPluginsCatalogV1Schema.safeParse(rawCommercial);
    if (!parsedCommercial.success) {
      const issues = parsedCommercial.error.issues
        .map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      throw new Error(`Invalid commercial plugin catalog at plugins/commercial.json: ${issues}`);
    }
    for (const item of parsedCommercial.data.plugins) {
      if (seenNames.has(item.name)) {
        throw new Error(
          `Duplicate plugin name "${item.name}" in plugins/commercial.json (collides with another catalog entry)`,
        );
      }
      seenNames.add(item.name);
      /** @type {PluginRegistryEntryV1} */
      const commercialEntry = {
        name: item.name,
        version: item.version,
        description: item.description,
        bundled: false,
        tier: item.tier,
        installable: false,
        ...(item.category !== undefined ? { category: item.category } : {}),
        provides: dedupeStrings(item.provides),
        needs: [...dedupeStrings(item.needs)].sort(compareAscii),
        minThermite: item.minThermite,
        defaultEnabled: false,
        uiSlots: dedupeStrings(item.uiSlots),
      };
      plugins.push(commercialEntry);
    }
  }

  plugins.sort((a, b) => compareAscii(a.name, b.name));

  const generatedAt = resolveStableGeneratedAt(
    [
      join(rootDir, SITE_PUBLIC_DIR_REL, "plugins/registry.json"),
      join(rootDir, "plugins/registry.json"),
    ],
    "plugins",
    plugins,
    nowIso,
  );

  const payload = PluginsRegistryV1Schema.parse({
    schemaVersion: 1,
    generatedAt,
    plugins,
  });

  return {
    payload,
    json: formatBiomeJson(payload),
  };
}

/**
 * Validates and builds the Releases Registry (`docs/_site/public/releases.json`) from root
 * `package.json`, preserving existing `publishedAt`/`generatedAt`/`digest` when content matches.
 * @param {string} rootDir
 * @param {string} nowIso
 * @returns {{ payload: ReleasesRegistryV1; json: string }}
 */
export function buildReleasesRegistry(rootDir, nowIso) {
  const rootPkgPath = join(rootDir, "package.json");
  if (!existsSync(rootPkgPath)) {
    throw new Error(`Missing root package.json at ${rootPkgPath}`);
  }
  const rootPkg = tryReadJsonObject(rootPkgPath);
  const version = rootPkg && typeof rootPkg.version === "string" ? rootPkg.version.trim() : "";
  if (!version) {
    throw new Error("Root package.json is missing a valid version string");
  }

  const releasesSitePath = join(rootDir, SITE_PUBLIC_DIR_REL, "releases.json");
  const existing = tryReadJsonObject(releasesSitePath);
  /** @type {Record<string, unknown> | undefined} */
  let existingEntry;
  if (existing && Array.isArray(existing.releases)) {
    const match = existing.releases.find(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        !Array.isArray(item) &&
        /** @type {Record<string, unknown>} */ (item).version === version,
    );
    if (match && typeof match === "object" && !Array.isArray(match)) {
      existingEntry = /** @type {Record<string, unknown>} */ (match);
    }
  }

  const tag = `v${version}`;
  const isPrerelease = version.includes("-");
  const publishedAt =
    existingEntry &&
    typeof existingEntry.publishedAt === "string" &&
    ISO_UTC_RE.test(existingEntry.publishedAt)
      ? existingEntry.publishedAt
      : nowIso;
  const digest =
    existingEntry &&
    typeof existingEntry.digest === "string" &&
    OCI_DIGEST_RE.test(existingEntry.digest)
      ? existingEntry.digest
      : undefined;

  /** @type {ReleaseRegistryEntryV1} */
  const releaseEntry = {
    version,
    tag,
    publishedAt,
    image: `ghcr.io/iammrduncan/thermite:${tag}`,
    ...(digest !== undefined ? { digest } : {}),
    minRunnerVersion: version,
    notesUrl: `https://github.com/iammrduncan/thermite/releases/tag/${tag}`,
  };

  const channels = isPrerelease
    ? { stable: null, prerelease: version }
    : { stable: version, prerelease: null };
  const releases = [releaseEntry];

  let generatedAt = nowIso;
  if (
    existing &&
    typeof existing.generatedAt === "string" &&
    ISO_UTC_RE.test(existing.generatedAt) &&
    existing.latest === version &&
    JSON.stringify(existing.channels) === JSON.stringify(channels) &&
    JSON.stringify(existing.releases) === JSON.stringify(releases)
  ) {
    generatedAt = existing.generatedAt;
  }

  const payload = ReleasesRegistryV1Schema.parse({
    schemaVersion: 1,
    generatedAt,
    latest: version,
    channels,
    releases,
  });

  return {
    payload,
    json: formatBiomeJson(payload),
  };
}

/**
 * Parses a Cloudflare Pages `_headers` file into a map of path rules -> lowercase header map.
 * @param {string} src
 * @returns {Map<string, Map<string, string>>}
 */
export function parseCloudflareHeaders(src) {
  /** @type {Map<string, Map<string, string>>} */
  const rules = new Map();
  /** @type {string | null} */
  let currentPath = null;

  for (const rawLine of src.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (/^[ \t]/.test(rawLine)) {
      if (!currentPath) continue;
      const sepIdx = trimmed.indexOf(":");
      if (sepIdx <= 0) continue;
      const headerName = trimmed.slice(0, sepIdx).trim().toLowerCase();
      const headerVal = trimmed.slice(sepIdx + 1).trim();
      let map = rules.get(currentPath);
      if (!map) {
        map = new Map();
        rules.set(currentPath, map);
      }
      map.set(headerName, headerVal);
    } else {
      currentPath = trimmed;
      if (!rules.has(currentPath)) {
        rules.set(currentPath, new Map());
      }
    }
  }
  return rules;
}

/**
 * Maps every URL in `DEFAULT_SYSTEM_REGISTRIES` to its expected Cloudflare Pages path and
 * relative path under `docs/_site/public/`.
 * @returns {Array<{ key: string; url: string; pathname: string; siteRelPath: string }>}
 */
export function resolveDefaultRegistrySiteTargets() {
  /** @type {Array<{ key: string; url: string; pathname: string; siteRelPath: string }>} */
  const targets = [];
  for (const [key, url] of Object.entries(DEFAULT_SYSTEM_REGISTRIES)) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`DEFAULT_SYSTEM_REGISTRIES.${key} is not a valid URL: "${url}"`);
    }
    if (parsed.origin !== SITE_ORIGIN) {
      throw new Error(`DEFAULT_SYSTEM_REGISTRIES.${key} ("${url}") must point to ${SITE_ORIGIN}`);
    }
    if (!parsed.pathname.startsWith("/") || parsed.pathname.includes("..")) {
      throw new Error(
        `DEFAULT_SYSTEM_REGISTRIES.${key} ("${url}") has an invalid pathname "${parsed.pathname}"`,
      );
    }
    const cleanRel = parsed.pathname.replace(/^\/+/, "");
    targets.push({
      key,
      url,
      pathname: parsed.pathname,
      siteRelPath: `${SITE_PUBLIC_DIR_REL}/${cleanRel}`,
    });
  }
  return targets;
}

/**
 * Validates that `docs/_site/public/_headers` defines required JSON, Cache-Control, and CORS
 * headers for every default system registry path.
 * @param {string} rootDir
 * @param {readonly { key: string; url: string; pathname: string; siteRelPath: string }[]} targets
 * @returns {string[]}
 */
export function validateCloudflareHeaders(rootDir, targets) {
  /** @type {string[]} */
  const errors = [];
  const headersPath = join(rootDir, HEADERS_REL);
  if (!existsSync(headersPath)) {
    return [`Missing Cloudflare Pages headers file: ${HEADERS_REL}`];
  }
  const rules = parseCloudflareHeaders(readFileSync(headersPath, "utf8"));

  for (const target of targets) {
    const headers = rules.get(target.pathname);
    if (!headers) {
      errors.push(
        `${HEADERS_REL} is missing an explicit rule block for "${target.pathname}" (DEFAULT_SYSTEM_REGISTRIES.${target.key})`,
      );
      continue;
    }
    const contentType = headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType !== "application/json; charset=utf-8") {
      errors.push(
        `${HEADERS_REL} rule "${target.pathname}" must set "Content-Type: application/json; charset=utf-8" (found ${JSON.stringify(headers.get("content-type") ?? null)})`,
      );
    }
    const cacheControl = headers.get("cache-control") ?? "";
    if (!/\bpublic\b/i.test(cacheControl) || !/\bmax-age=\d+\b/i.test(cacheControl)) {
      errors.push(
        `${HEADERS_REL} rule "${target.pathname}" must set a public Cache-Control header with max-age (found ${JSON.stringify(cacheControl || null)})`,
      );
    }
    const cors = headers.get("access-control-allow-origin") ?? "";
    if (cors !== "*") {
      errors.push(
        `${HEADERS_REL} rule "${target.pathname}" must set "Access-Control-Allow-Origin: *" (found ${JSON.stringify(cors || null)})`,
      );
    }
  }

  return errors;
}

/**
 * Lists all `thermite.yaml` files recursively under `dir`, returning repo-relative POSIX paths.
 * @param {string} rootDir
 * @param {string} dir
 * @returns {string[]}
 */
function findSiteYamlFiles(rootDir, dir) {
  if (!existsSync(dir)) return [];
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { recursive: true })) {
    const rel = String(entry).split("\\").join("/");
    if (!rel.endsWith("/thermite.yaml") && rel !== "thermite.yaml") continue;
    out.push(relative(rootDir, join(dir, rel)).split("\\").join("/"));
  }
  return out.sort(compareAscii);
}

/**
 * Writes a file creating parent directories automatically.
 * @param {string} absPath
 * @param {string | Buffer} content
 */
function writeFileEnsuringDir(absPath, content) {
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content);
}

/**
 * Executes registry generation or `--check` verification against `rootDir`.
 * @param {{ rootDir?: string; check?: boolean; nowIso?: string }} [opts]
 * @returns {{
 *   ok: boolean;
 *   errors: string[];
 *   templatesCount: number;
 *   pluginsCount: number;
 *   bundledPluginsCount: number;
 *   latestRelease: string;
 *   writtenFiles: string[];
 * }}
 */
export function runRegistriesGenerator(opts = {}) {
  const rootDir = resolve(opts.rootDir ?? DEFAULT_REPO_ROOT);
  const check = opts.check === true;
  const nowIso = opts.nowIso ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  const defaultTargets = resolveDefaultRegistrySiteTargets();
  const templatesRes = buildTemplatesRegistry(rootDir, nowIso);
  const pluginsRes = buildPluginsRegistry(rootDir, nowIso);
  const releasesRes = buildReleasesRegistry(rootDir, nowIso);

  /** @type {Array<{ relPath: string; content: string; schema: { safeParse: (v: unknown) => { success: boolean; error?: { issues: Array<{ path: PropertyKey[]; message: string }> } } } }>} */
  const jsonTargets = [
    {
      relPath: "examples/registry.json",
      content: templatesRes.json,
      schema: TemplatesRegistryV1Schema,
    },
    {
      relPath: `${SITE_PUBLIC_DIR_REL}/examples/registry.json`,
      content: templatesRes.json,
      schema: TemplatesRegistryV1Schema,
    },
    {
      relPath: "plugins/registry.json",
      content: pluginsRes.json,
      schema: PluginsRegistryV1Schema,
    },
    {
      relPath: `${SITE_PUBLIC_DIR_REL}/plugins/registry.json`,
      content: pluginsRes.json,
      schema: PluginsRegistryV1Schema,
    },
    {
      relPath: `${SITE_PUBLIC_DIR_REL}/releases.json`,
      content: releasesRes.json,
      schema: ReleasesRegistryV1Schema,
    },
  ];

  const generatedSitePaths = new Set(jsonTargets.map((t) => t.relPath));
  /** @type {string[]} */
  const errors = [];

  for (const target of defaultTargets) {
    if (!generatedSitePaths.has(target.siteRelPath)) {
      errors.push(
        `DEFAULT_SYSTEM_REGISTRIES.${target.key} (${target.url}) maps to ${target.siteRelPath}, which is not produced by scripts/generate-registries.mjs`,
      );
    }
  }

  /** @type {string[]} */
  const writtenFiles = [];

  if (!check) {
    if (errors.length > 0) {
      return {
        ok: false,
        errors,
        templatesCount: templatesRes.payload.templates.length,
        pluginsCount: pluginsRes.payload.plugins.length,
        bundledPluginsCount: pluginsRes.payload.plugins.filter((p) => p.bundled).length,
        latestRelease: releasesRes.payload.latest,
        writtenFiles,
      };
    }
    for (const target of jsonTargets) {
      writeFileEnsuringDir(join(rootDir, target.relPath), target.content);
      writtenFiles.push(target.relPath);
    }
    for (const syncFile of templatesRes.yamlSyncFiles) {
      writeFileEnsuringDir(join(rootDir, syncFile.relSitePath), syncFile.bytes);
      writtenFiles.push(syncFile.relSitePath);
    }
    return {
      ok: true,
      errors: [],
      templatesCount: templatesRes.payload.templates.length,
      pluginsCount: pluginsRes.payload.plugins.length,
      bundledPluginsCount: pluginsRes.payload.plugins.filter((p) => p.bundled).length,
      latestRelease: releasesRes.payload.latest,
      writtenFiles,
    };
  }

  // --check mode: verify every URL in DEFAULT_SYSTEM_REGISTRIES maps to an existing site file.
  for (const target of defaultTargets) {
    const absPath = join(rootDir, target.siteRelPath);
    if (!existsSync(absPath)) {
      errors.push(
        `Missing public registry file for DEFAULT_SYSTEM_REGISTRIES.${target.key} (${target.url}): expected ${target.siteRelPath}`,
      );
    }
  }

  // Verify every JSON copy exists, passes strict Zod schemaVersion: 1 validation, and matches byte-for-byte.
  for (const target of jsonTargets) {
    const absPath = join(rootDir, target.relPath);
    if (!existsSync(absPath)) {
      errors.push(
        `Missing generated registry file: ${target.relPath} (run "npm run registries:generate")`,
      );
      continue;
    }
    const actualText = readFileSync(absPath, "utf8");
    /** @type {unknown} */
    let parsedJson;
    try {
      parsedJson = JSON.parse(actualText);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`Corrupted JSON in ${target.relPath}: ${msg}`);
      continue;
    }
    const schemaCheck = target.schema.safeParse(parsedJson);
    if (!schemaCheck.success) {
      const details = (schemaCheck.error?.issues ?? [])
        .map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      errors.push(`Schema validation failed for ${target.relPath}: ${details}`);
      continue;
    }
    if (actualText !== target.content) {
      errors.push(
        `Registry drift detected in ${target.relPath}: file does not match generated output byte-for-byte (run "npm run registries:generate")`,
      );
    }
  }

  // Verify synced template YAML files in docs/_site/public/examples/ match sources byte-for-byte.
  const expectedYamlPaths = new Set(templatesRes.yamlSyncFiles.map((f) => f.relSitePath));
  for (const syncFile of templatesRes.yamlSyncFiles) {
    const absSite = join(rootDir, syncFile.relSitePath);
    if (!existsSync(absSite)) {
      errors.push(
        `Missing synced template YAML: ${syncFile.relSitePath} (source: ${syncFile.sourceRelPath}; run "npm run registries:generate")`,
      );
      continue;
    }
    const actualBytes = readFileSync(absSite);
    if (!actualBytes.equals(syncFile.bytes)) {
      errors.push(
        `Synced template YAML drift in ${syncFile.relSitePath}: differs from ${syncFile.sourceRelPath} (run "npm run registries:generate")`,
      );
    }
  }

  // Flag stale orphaned thermite.yaml files under docs/_site/public/examples/.
  for (const foundRel of findSiteYamlFiles(
    rootDir,
    join(rootDir, SITE_PUBLIC_DIR_REL, "examples"),
  )) {
    if (!expectedYamlPaths.has(foundRel)) {
      errors.push(
        `Orphaned template YAML on site: ${foundRel} has no matching source under examples/`,
      );
    }
  }

  // Verify Cloudflare Pages _headers rules for all 3 registry paths.
  errors.push(...validateCloudflareHeaders(rootDir, defaultTargets));

  return {
    ok: errors.length === 0,
    errors,
    templatesCount: templatesRes.payload.templates.length,
    pluginsCount: pluginsRes.payload.plugins.length,
    bundledPluginsCount: pluginsRes.payload.plugins.filter((p) => p.bundled).length,
    latestRelease: releasesRes.payload.latest,
    writtenFiles,
  };
}

/**
 * Parses CLI flags and executes the generator.
 * @param {readonly string[]} argv
 */
function main(argv) {
  let check = false;
  let rootDir = DEFAULT_REPO_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--root") {
      const next = argv[i + 1];
      if (!next) {
        console.error("generate-registries: --root requires a directory argument");
        process.exit(1);
      }
      rootDir = resolve(next);
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node --experimental-strip-types scripts/generate-registries.mjs [--check] [--root <dir>]",
      );
      return;
    } else {
      console.error(`generate-registries: unknown argument "${arg}"`);
      process.exit(1);
    }
  }

  try {
    const result = runRegistriesGenerator({ rootDir, check });
    if (!result.ok) {
      for (const err of result.errors) {
        console.error(`generate-registries: ${err}`);
      }
      console.error(
        `generate-registries: failed (${result.errors.length} issue${result.errors.length === 1 ? "" : "s"})`,
      );
      process.exit(1);
    }
    const modeLabel = check ? "up to date" : `generated ${result.writtenFiles.length} files`;
    console.log(
      `generate-registries: ${modeLabel} (${result.templatesCount} template${result.templatesCount === 1 ? "" : "s"}, ${result.pluginsCount} plugins [${result.bundledPluginsCount} bundled], latest ${result.latestRelease})`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`generate-registries: ${msg}`);
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  main(process.argv.slice(2));
}
