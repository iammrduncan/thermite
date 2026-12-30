#!/usr/bin/env node
// @ts-check
// Deterministic generator and CI anti-break gate for Thermite v1 public system registries:
//   - Templates: examples/registry.json
//   - Plugins:   plugins/registry.json (incl. plugin-breaks.json validation & all 6 bundled plugins)
//   - Releases:  releases.json (repo root, preserving release history newest-first + version parity)
//   - Headers:   packages/website/public/_headers
//
// Usage:
//   node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/generate-registries.mjs
//   node --experimental-strip-types scripts/generate-registries.mjs --check
//   node --experimental-strip-types scripts/generate-registries.mjs --check --root /path/to/repo

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { PluginManifestSchema, SEMVER_RE } from "@thermite/core/plugin";
import {
  CommercialPluginsCatalogV1Schema,
  compareSemver,
  DEFAULT_SYSTEM_REGISTRIES,
  isPrereleaseVersion,
  PluginsRegistryV1Schema,
  ReleaseRegistryEntryV1Schema,
  ReleasesRegistryV1Schema,
  SHA256_HEX_RE,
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
export const HEADERS_REL = "packages/website/public/_headers";
export const RELEASES_REGISTRY_REL = "releases.json";

/** Matches `BUILTIN_BUNDLED_PLUGIN_SLUGS` in `packages/control/src/plugins/loader.ts`. */
export const REQUIRED_BUNDLED_PLUGINS = [
  "git-sync",
  "nats",
  "dashboards",
  "notebooks",
  "thermy",
  "web",
];

const INDEPENDENT_VERSION_PACKAGES = new Set(["@iammrduncan/magnesium"]);

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const OCI_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const THERMITE_VERSION_CONST_RE = /export\s+const\s+THERMITE_VERSION\s*=\s*"([^"]+)"/;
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
 * Validates `packages/core/src/plugin/plugin-breaks.json` against `PluginBreaksFile`.
 * @param {string} rootDir
 */
export function validatePluginBreaksFile(rootDir) {
  const breaksPath = join(rootDir, "packages/core/src/plugin/plugin-breaks.json");
  if (!existsSync(breaksPath)) {
    throw new Error(`Missing plugin-breaks.json at ${breaksPath}`);
  }
  /** @type {unknown} */
  let breaksRaw;
  try {
    breaksRaw = JSON.parse(readFileSync(breaksPath, "utf8"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in packages/core/src/plugin/plugin-breaks.json: ${msg}`);
  }
  if (!breaksRaw || typeof breaksRaw !== "object" || Array.isArray(breaksRaw)) {
    throw new Error(
      "packages/core/src/plugin/plugin-breaks.json must be a JSON object { version, breaks }",
    );
  }
  const obj = /** @type {Record<string, unknown>} */ (breaksRaw);
  const allowedTopKeys = new Set(["version", "breaks"]);
  for (const key of Object.keys(obj)) {
    if (!allowedTopKeys.has(key)) {
      throw new Error(`Unexpected key "${key}" in packages/core/src/plugin/plugin-breaks.json`);
    }
  }
  if (typeof obj.version !== "string" || !SEMVER_RE.test(obj.version)) {
    throw new Error(
      `packages/core/src/plugin/plugin-breaks.json must have a valid SemVer "version" string (found ${JSON.stringify(obj.version)})`,
    );
  }
  if (!Array.isArray(obj.breaks)) {
    throw new Error('packages/core/src/plugin/plugin-breaks.json "breaks" must be an array');
  }
  const allowedRuleKeys = new Set([
    "id",
    "since",
    "reason",
    "pattern",
    "minThermite",
    "removedHook",
  ]);
  /** @type {Set<string>} */
  const seenRuleIds = new Set();
  for (let i = 0; i < obj.breaks.length; i += 1) {
    const rule = obj.breaks[i];
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
      throw new Error(`plugin-breaks.json breaks[${i}] must be a JSON object`);
    }
    const r = /** @type {Record<string, unknown>} */ (rule);
    for (const key of Object.keys(r)) {
      if (!allowedRuleKeys.has(key)) {
        throw new Error(`plugin-breaks.json breaks[${i}] has unexpected key "${key}"`);
      }
    }
    if (typeof r.id !== "string" || r.id.trim().length === 0) {
      throw new Error(`plugin-breaks.json breaks[${i}] must have a non-empty string "id"`);
    }
    if (seenRuleIds.has(r.id)) {
      throw new Error(`plugin-breaks.json contains duplicate break rule id "${r.id}"`);
    }
    seenRuleIds.add(r.id);
    if (typeof r.since !== "string" || !SEMVER_RE.test(r.since)) {
      throw new Error(`plugin-breaks.json breaks[${i}] ("${r.id}") must have valid SemVer "since"`);
    }
    if (typeof r.reason !== "string" || r.reason.trim().length === 0) {
      throw new Error(
        `plugin-breaks.json breaks[${i}] ("${r.id}") must have a non-empty string "reason"`,
      );
    }
    if (r.pattern !== undefined) {
      if (typeof r.pattern !== "string" || r.pattern.length === 0) {
        throw new Error(
          `plugin-breaks.json breaks[${i}] ("${r.id}") "pattern" must be a non-empty string`,
        );
      }
      try {
        // Validate RegExp syntax eagerly without executing untrusted input against it.
        new RegExp(r.pattern);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `plugin-breaks.json breaks[${i}] ("${r.id}") has invalid RegExp "pattern": ${msg}`,
        );
      }
    }
    if (r.minThermite !== undefined) {
      if (typeof r.minThermite !== "string" || !SEMVER_RE.test(r.minThermite)) {
        throw new Error(
          `plugin-breaks.json breaks[${i}] ("${r.id}") "minThermite" must be valid SemVer`,
        );
      }
    }
    if (r.removedHook !== undefined) {
      if (typeof r.removedHook !== "string" || r.removedHook.trim().length === 0) {
        throw new Error(
          `plugin-breaks.json breaks[${i}] ("${r.id}") "removedHook" must be a non-empty string`,
        );
      }
    }
  }
}

/**
 * Validates and builds the Templates Registry (`examples/registry.json`) from
 * `examples/<domain>/<slug>/`.
 * @param {string} rootDir
 * @param {string} nowIso
 * @returns {{
 *   payload: TemplatesRegistryV1;
 *   json: string;
 * }}
 */
export function buildTemplatesRegistry(rootDir, nowIso) {
  const examplesRoot = join(rootDir, "examples");
  if (!existsSync(examplesRoot) || !statSync(examplesRoot).isDirectory()) {
    throw new Error(`Missing examples/ directory at ${examplesRoot}`);
  }

  /** @type {TemplateRegistryEntryV1[]} */
  const templates = [];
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
    }
  }

  if (templates.length === 0) {
    throw new Error("No starter templates found under examples/<domain>/<slug>/thermite.yaml");
  }

  templates.sort((a, b) => compareAscii(a.id, b.id));

  const generatedAt = resolveStableGeneratedAt(
    [join(rootDir, "examples/registry.json")],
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
 * Validates and builds the Plugins Registry (`plugins/registry.json`) from `plugins/*`,
 * bundled control plugins, and `plugins/commercial.json`.
 * @param {string} rootDir
 * @param {string} nowIso
 * @returns {{ payload: PluginsRegistryV1; json: string }}
 */
export function buildPluginsRegistry(rootDir, nowIso) {
  validatePluginBreaksFile(rootDir);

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

  for (const requiredBundled of REQUIRED_BUNDLED_PLUGINS) {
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
    [join(rootDir, "plugins/registry.json")],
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
 * Validates and builds the Releases Registry (repo root `releases.json`) from root
 * `package.json`, preserving historical `releases[]` entries newest-first as well as existing
 * `publishedAt`/`generatedAt`/`digest`/`sourceTarballSha256`/`minRunnerVersion`.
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
  if (!version || !SEMVER_RE.test(version)) {
    throw new Error("Root package.json is missing a valid SemVer version string");
  }

  const releasesPath = join(rootDir, RELEASES_REGISTRY_REL);
  const existing = tryReadJsonObject(releasesPath);
  /** @type {Record<string, unknown> | undefined} */
  let existingCurrent;
  /** @type {Map<string, ReleaseRegistryEntryV1>} */
  const historicalByVersion = new Map();

  if (existing && Array.isArray(existing.releases)) {
    for (let i = 0; i < existing.releases.length; i += 1) {
      const item = existing.releases[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error(`${RELEASES_REGISTRY_REL} releases[${i}] must be a JSON object`);
      }
      const rec = /** @type {Record<string, unknown>} */ (item);
      if (rec.version === version) {
        existingCurrent = rec;
        continue;
      }
      const parsedHist = ReleaseRegistryEntryV1Schema.safeParse(rec);
      if (!parsedHist.success) {
        const issues = parsedHist.error.issues
          .map((iss) => `${iss.path.map(String).join(".") || "(root)"}: ${iss.message}`)
          .join("; ");
        throw new Error(
          `Invalid historical release entry in ${RELEASES_REGISTRY_REL} releases[${i}]: ${issues}`,
        );
      }
      if (!historicalByVersion.has(parsedHist.data.version)) {
        historicalByVersion.set(parsedHist.data.version, parsedHist.data);
      }
    }
  }

  const tag = `v${version}`;
  const publishedAt =
    existingCurrent &&
    typeof existingCurrent.publishedAt === "string" &&
    ISO_UTC_RE.test(existingCurrent.publishedAt)
      ? existingCurrent.publishedAt
      : nowIso;
  const digest =
    existingCurrent &&
    typeof existingCurrent.digest === "string" &&
    OCI_DIGEST_RE.test(existingCurrent.digest)
      ? existingCurrent.digest
      : undefined;
  const sourceTarballSha256 =
    existingCurrent &&
    typeof existingCurrent.sourceTarballSha256 === "string" &&
    SHA256_HEX_RE.test(existingCurrent.sourceTarballSha256)
      ? existingCurrent.sourceTarballSha256
      : undefined;
  const previousRelease = [...historicalByVersion.values()]
    .sort((a, b) => compareSemver(b.version, a.version))
    .find((r) => compareSemver(r.version, version) < 0);
  const minRunnerVersion =
    existingCurrent &&
    typeof existingCurrent.minRunnerVersion === "string" &&
    SEMVER_RE.test(existingCurrent.minRunnerVersion)
      ? existingCurrent.minRunnerVersion
      : previousRelease &&
          typeof previousRelease.minRunnerVersion === "string" &&
          SEMVER_RE.test(previousRelease.minRunnerVersion) &&
          compareSemver(previousRelease.minRunnerVersion, version) <= 0
        ? previousRelease.minRunnerVersion
        : version;

  /** @type {ReleaseRegistryEntryV1} */
  const currentEntry = {
    version,
    tag,
    publishedAt,
    image: `ghcr.io/iammrduncan/thermite:${tag}`,
    ...(digest !== undefined ? { digest } : {}),
    ...(sourceTarballSha256 !== undefined ? { sourceTarballSha256 } : {}),
    minRunnerVersion,
    notesUrl: `https://github.com/iammrduncan/thermite/releases/tag/${tag}`,
  };

  /** @type {ReleaseRegistryEntryV1[]} */
  const releases = [currentEntry, ...historicalByVersion.values()].sort((a, b) =>
    compareSemver(b.version, a.version),
  );

  const latestStable = releases.find((r) => !isPrereleaseVersion(r.version))?.version ?? null;
  const latestPrereleaseCandidate =
    releases.find((r) => isPrereleaseVersion(r.version))?.version ?? null;
  const latestPrerelease =
    latestPrereleaseCandidate !== null &&
    (latestStable === null || compareSemver(latestPrereleaseCandidate, latestStable) > 0)
      ? latestPrereleaseCandidate
      : null;

  const channels = {
    stable: latestStable,
    prerelease: latestPrerelease,
  };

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
 * Verifies version parity across root `package.json`, `THERMITE_VERSION` in
 * `packages/core/src/index.ts`, workspace `packages/*\/package.json` (excluding independent
 * `@iammrduncan/magnesium`), and `releases.json` `latest`.
 * @param {string} rootDir
 * @param {string} latestRelease
 * @returns {string[]}
 */
export function validateVersionParity(rootDir, latestRelease) {
  /** @type {string[]} */
  const errors = [];
  const rootPkg = tryReadJsonObject(join(rootDir, "package.json"));
  const rootVersion = rootPkg && typeof rootPkg.version === "string" ? rootPkg.version.trim() : "";
  if (!rootVersion) {
    return ["Missing or invalid version in root package.json"];
  }

  if (latestRelease !== rootVersion) {
    errors.push(
      `Version parity mismatch: ${RELEASES_REGISTRY_REL} latest "${latestRelease}" !== root package.json "${rootVersion}"`,
    );
  }

  const coreIndexPath = join(rootDir, "packages/core/src/index.ts");
  if (!existsSync(coreIndexPath)) {
    errors.push("Version parity check failed: missing packages/core/src/index.ts");
  } else {
    const coreSrc = readFileSync(coreIndexPath, "utf8");
    const match = THERMITE_VERSION_CONST_RE.exec(coreSrc);
    const coreVersion = match?.[1]?.trim();
    if (!coreVersion) {
      errors.push(
        "Version parity check failed: THERMITE_VERSION constant not found in packages/core/src/index.ts",
      );
    } else if (coreVersion !== rootVersion) {
      errors.push(
        `Version parity mismatch: packages/core/src/index.ts THERMITE_VERSION "${coreVersion}" !== root package.json "${rootVersion}"`,
      );
    }
  }

  const packagesDir = join(rootDir, "packages");
  for (const dirName of listSubdirs(packagesDir)) {
    const pkgPath = join(packagesDir, dirName, "package.json");
    if (!existsSync(pkgPath)) continue;
    const pkg = tryReadJsonObject(pkgPath);
    if (!pkg) {
      errors.push(`Version parity check failed: invalid JSON in packages/${dirName}/package.json`);
      continue;
    }
    const pkgName = typeof pkg.name === "string" ? pkg.name : dirName;
    if (INDEPENDENT_VERSION_PACKAGES.has(pkgName)) continue;
    const pkgVersion = typeof pkg.version === "string" ? pkg.version.trim() : "";
    if (pkgVersion !== rootVersion) {
      errors.push(
        `Version parity mismatch: packages/${dirName}/package.json (${pkgName}) version "${pkgVersion}" !== root package.json "${rootVersion}"`,
      );
    }
  }

  return errors;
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
 * Maps every URL in `DEFAULT_SYSTEM_REGISTRIES` to its expected Cloudflare Pages pathname and
 * canonical repo-relative output path.
 * @returns {Array<{ key: string; url: string; pathname: string; repoRelPath: string }>}
 */
export function resolveDefaultRegistryTargets() {
  /** @type {Array<{ key: string; url: string; pathname: string; repoRelPath: string }>} */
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
      repoRelPath: cleanRel,
    });
  }
  return targets;
}

/**
 * Validates that `packages/website/public/_headers` defines required security, JSON/text
 * Content-Type, Cache-Control, and CORS headers for `/*`, every default system registry path,
 * installer/agent scripts (`/setup.sh`, `/join.sh`, `/agent-setup.txt`), and static API JSONs
 * (`/api/openapi.json`, `/api/catalog.json`).
 * @param {string} rootDir
 * @param {readonly { key: string; url: string; pathname: string; repoRelPath: string }[]} targets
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

  const rootRule = rules.get("/*");
  if (!rootRule) {
    errors.push(`${HEADERS_REL} is missing the global "/*" security header rule block`);
  } else {
    const hsts = rootRule.get("strict-transport-security") ?? "";
    if (!/\bmax-age=\d+\b/i.test(hsts)) {
      errors.push(
        `${HEADERS_REL} rule "/*" must set "Strict-Transport-Security" with max-age (found ${JSON.stringify(hsts || null)})`,
      );
    }
    const nosniff = rootRule.get("x-content-type-options")?.toLowerCase() ?? "";
    if (nosniff !== "nosniff") {
      errors.push(
        `${HEADERS_REL} rule "/*" must set "X-Content-Type-Options: nosniff" (found ${JSON.stringify(rootRule.get("x-content-type-options") ?? null)})`,
      );
    }
  }

  /** @type {Array<{ pathname: string; label: string }>} */
  const jsonTargets = [
    ...targets.map((t) => ({ pathname: t.pathname, label: `DEFAULT_SYSTEM_REGISTRIES.${t.key}` })),
    { pathname: "/api/openapi.json", label: "static OpenAPI spec" },
    { pathname: "/api/catalog.json", label: "static API catalog" },
  ];

  for (const target of jsonTargets) {
    const headers = rules.get(target.pathname);
    if (!headers) {
      errors.push(
        `${HEADERS_REL} is missing an explicit rule block for "${target.pathname}" (${target.label})`,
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
    if (
      !/\bpublic\b/i.test(cacheControl) ||
      !/\bmax-age=\d+\b/i.test(cacheControl) ||
      !/\bstale-while-revalidate=\d+\b/i.test(cacheControl)
    ) {
      errors.push(
        `${HEADERS_REL} rule "${target.pathname}" must set Cache-Control with public, max-age, and stale-while-revalidate (found ${JSON.stringify(cacheControl || null)})`,
      );
    }
    const cors = headers.get("access-control-allow-origin") ?? "";
    if (cors !== "*") {
      errors.push(
        `${HEADERS_REL} rule "${target.pathname}" must set "Access-Control-Allow-Origin: *" (found ${JSON.stringify(cors || null)})`,
      );
    }
  }

  for (const pathname of ["/setup.sh", "/join.sh", "/agent-setup.txt"]) {
    const headers = rules.get(pathname);
    if (!headers) {
      errors.push(`${HEADERS_REL} is missing an explicit rule block for "${pathname}"`);
      continue;
    }
    const contentType = headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType !== "text/plain; charset=utf-8") {
      errors.push(
        `${HEADERS_REL} rule "${pathname}" must set "Content-Type: text/plain; charset=utf-8" (found ${JSON.stringify(headers.get("content-type") ?? null)})`,
      );
    }
    const cacheControl = headers.get("cache-control") ?? "";
    if (!/\bno-cache\b/i.test(cacheControl)) {
      errors.push(
        `${HEADERS_REL} rule "${pathname}" must set "Cache-Control: no-cache" (found ${JSON.stringify(cacheControl || null)})`,
      );
    }
    const cors = headers.get("access-control-allow-origin") ?? "";
    if (cors !== "*") {
      errors.push(
        `${HEADERS_REL} rule "${pathname}" must set "Access-Control-Allow-Origin: *" (found ${JSON.stringify(cors || null)})`,
      );
    }
  }

  return errors;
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

  const defaultTargets = resolveDefaultRegistryTargets();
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
      relPath: "plugins/registry.json",
      content: pluginsRes.json,
      schema: PluginsRegistryV1Schema,
    },
    {
      relPath: RELEASES_REGISTRY_REL,
      content: releasesRes.json,
      schema: ReleasesRegistryV1Schema,
    },
  ];

  const generatedRepoPaths = new Set(jsonTargets.map((t) => t.relPath));
  /** @type {string[]} */
  const errors = [];

  for (const target of defaultTargets) {
    if (!generatedRepoPaths.has(target.repoRelPath)) {
      errors.push(
        `DEFAULT_SYSTEM_REGISTRIES.${target.key} (${target.url}) maps to ${target.repoRelPath}, which is not produced by scripts/generate-registries.mjs`,
      );
    }
  }

  errors.push(...validateVersionParity(rootDir, releasesRes.payload.latest));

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

  // --check mode: verify every URL in DEFAULT_SYSTEM_REGISTRIES maps to an existing repo file.
  for (const target of defaultTargets) {
    const absPath = join(rootDir, target.repoRelPath);
    if (!existsSync(absPath)) {
      errors.push(
        `Missing public registry file for DEFAULT_SYSTEM_REGISTRIES.${target.key} (${target.url}): expected ${target.repoRelPath}`,
      );
    }
  }

  // Verify every canonical registry JSON exists, passes strict Zod schemaVersion: 1 validation, and matches byte-for-byte.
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

  // Verify Cloudflare Pages _headers rules in packages/website/public/_headers.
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
