// @ts-check
// Ratchet-free binary structural documentation & asset guardrails (npm run check:docs).
// Zero JSON baseline ratchets or --lower traps (process.md Red Line #8).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { actionInputJsonSchema, CORE_ACTIONS } from "@thermite/core/api";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { DocsManifestSchema } from "@thermite/core/registries";
import { BUNDLED_PLUGIN_ACTION_SPECS } from "../../packages/control/src/plugins/bundled-action-specs.ts";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = resolve(dirname(SCRIPT_PATH), "../..");

export const MAX_DESKTOP_SCREENSHOT_BYTES = 120 * 1024;
export const MAX_MOBILE_SCREENSHOT_BYTES = 60 * 1024;
export const MAX_TOTAL_SCREENSHOT_BYTES = 3 * 1024 * 1024;
export const MIN_README_BYTES = 200;

const LEGACY_SITE_TOKEN = ["docs", "_site", ""].join("/");
const RETIRED_ROOT_DOCS = new Set([
  "docs/v1-quickstart.md",
  "docs/local-development.md",
  "docs/README.md",
]);
const ROOT_ACTIVE_DOCS = [
  "README.md",
  "AGENTS.md",
  "CONVENTIONS.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
];
const GOVERNANCE_ACTIVE_DOCS = [
  "docs/plan/v1/process.md",
  "docs/plan/v1/cutover-runbook.md",
  "docs/plan/v1/phases/_template.md",
];
const PRODUCT_GUIDE_SECTIONS = new Set(["Tutorials", "How-to", "Reference", "Explanation"]);
const FORBIDDEN_MANIFEST_SECTIONS = new Set(["Packages", "Project"]);
const FORBIDDEN_MANIFEST_REPO_PATHS = new Set([
  "readme.md",
  "agent-setup.txt",
  "security.md",
  "contributing.md",
  "docs/writing-docs.md",
]);
const BUNDLED_PLUGIN_README_RE =
  /^packages\/control\/src\/plugins\/([a-z0-9][a-z0-9-]*)\/readme\.md$/;
const EXTERNAL_PLUGIN_README_RE = /^plugins\/([a-z0-9][a-z0-9-]*)\/readme\.md$/;
const PLUGIN_WEBSITE_PATH_RE = /^\/plugins\/([a-z0-9][a-z0-9-]*)\/$/;
const SAFE_SCREENSHOT_NAME_RE = /^[a-z0-9][a-z0-9-]*\.webp$/;

/**
 * Recursively finds any `"readOnly": true` metadata emitted inside a sanitized input JSON Schema
 * while ignoring literal data fields (`default`, `enum`, `const`, `required`, `examples`) and
 * preserving properties literally named `readOnly`.
 * @param {unknown} node
 * @param {string} path
 * @param {string[]} hits
 */
function findReadOnlySchemaNoise(node, path, hits) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      findReadOnlySchemaNoise(node[i], `${path}[${i}]`, hits);
    }
    return;
  }
  const obj = /** @type {Record<string, unknown>} */ (node);
  for (const [k, v] of Object.entries(obj)) {
    if (k === "readOnly" && v === true) {
      hits.push(path);
      continue;
    }
    if (
      (k === "properties" || k === "$defs" || k === "definitions" || k === "patternProperties") &&
      v &&
      typeof v === "object" &&
      !Array.isArray(v)
    ) {
      for (const [pk, pv] of Object.entries(/** @type {Record<string, unknown>} */ (v))) {
        findReadOnlySchemaNoise(pv, `${path}.${pk}`, hits);
      }
      continue;
    }
    if (k === "default" || k === "enum" || k === "const" || k === "required" || k === "examples") {
      continue;
    }
    findReadOnlySchemaNoise(v, `${path}.${k}`, hits);
  }
}

/**
 * Walks an action's sanitized input JSON Schema up to `maxDepth` (depth 3) and collects any
 * property missing a non-empty `.describe()` description.
 * @param {unknown} schema
 * @param {number} depth
 * @param {number} maxDepth
 * @param {string} path
 * @param {string[]} missing
 * @returns {number}
 */
function collectUndescribedInputProperties(schema, depth, maxDepth, path, missing) {
  if (!schema || typeof schema !== "object" || depth > maxDepth) return 0;
  const obj = /** @type {Record<string, unknown>} */ (schema);
  let checked = 0;
  if (obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)) {
    for (const [key, value] of Object.entries(
      /** @type {Record<string, unknown>} */ (obj.properties),
    )) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      checked += 1;
      const desc = /** @type {Record<string, unknown>} */ (value).description;
      if (typeof desc !== "string" || desc.trim().length === 0) {
        missing.push(`${path}.${key} (depth ${depth})`);
      }
      checked += collectUndescribedInputProperties(
        value,
        depth + 1,
        maxDepth,
        `${path}.${key}`,
        missing,
      );
    }
  }
  if (obj.items && typeof obj.items === "object") {
    checked += collectUndescribedInputProperties(obj.items, depth, maxDepth, `${path}[]`, missing);
  }
  for (const branchKey of ["anyOf", "oneOf", "allOf"]) {
    const branches = obj[branchKey];
    if (Array.isArray(branches)) {
      for (const branch of branches) {
        checked += collectUndescribedInputProperties(branch, depth, maxDepth, path, missing);
      }
    }
  }
  if (
    obj.additionalProperties &&
    typeof obj.additionalProperties === "object" &&
    !Array.isArray(obj.additionalProperties)
  ) {
    checked += collectUndescribedInputProperties(
      obj.additionalProperties,
      depth,
      maxDepth,
      `${path}.*`,
      missing,
    );
  }
  return checked;
}

/** @param {string} repoRoot @returns {Set<string>} */
function discoverDiskOssPluginSlugs(repoRoot) {
  /** @type {Set<string>} */
  const slugs = new Set();
  for (const base of ["plugins", "packages/control/src/plugins"]) {
    const absBase = resolve(repoRoot, base);
    if (!existsSync(absBase) || !statSync(absBase).isDirectory()) continue;
    for (const d of readdirSync(absBase, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      slugs.add(d.name);
    }
  }
  return slugs;
}

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;
const EXTERNAL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/** @param {string} absDir @param {(rel: string) => boolean} [skipDir] @returns {string[]} */
function walkFiles(absDir, skipDir) {
  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) return [];
  /** @type {string[]} */
  const out = [];
  /** @param {string} dir @param {string} prefix */
  const visit = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git" || skipDir?.(rel)) continue;
        visit(abs, rel);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  };
  visit(absDir, "");
  return out;
}

/** @param {string} raw @returns {string} */
function stripInlineMarkdown(raw) {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/<\/?[^>]+>/g, "")
    .replace(/(\*\*|__|~~)/g, "")
    .trim();
}

/**
 * GitHub/Starlight heading slugifier (matches github-slugger).
 * @param {string} raw
 * @returns {string}
 */
export function slugifyHeading(raw) {
  return stripInlineMarkdown(raw)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/**
 * Extracts valid `#anchor` IDs from a Markdown document (ATX headings + explicit HTML `id=` anchors).
 * @param {string} markdown
 * @returns {Set<string>}
 */
export function extractMarkdownAnchors(markdown) {
  const body = markdown.replace(/^\uFEFF/, "").replace(FRONTMATTER_RE, "");
  /** @type {Set<string>} */
  const anchors = new Set();
  /** @type {Map<string, number>} */
  const counts = new Map();
  /** @type {{ char: string; len: number } | null} */
  let fence = null;

  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (!fence) {
      const fm = /^(`{3,}|~{3,})/.exec(trimmed);
      if (fm) {
        const marker = fm[1] ?? "```";
        fence = { char: marker[0] ?? "`", len: marker.length };
        continue;
      }
    } else {
      if (new RegExp(`^${fence.char}{${fence.len},}\\s*$`).test(trimmed)) fence = null;
      continue;
    }

    const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(trimmed);
    if (heading?.[1]) {
      const base = slugifyHeading(heading[1]);
      if (base) {
        const seen = counts.get(base) ?? 0;
        counts.set(base, seen + 1);
        anchors.add(seen === 0 ? base : `${base}-${seen}`);
      }
    }

    for (const idMatch of line.matchAll(/\bid=(?:"([^"]+)"|'([^']+)')/gi)) {
      const explicitId = (idMatch[1] ?? idMatch[2] ?? "").trim();
      if (explicitId) anchors.add(explicitId);
    }
  }
  return anchors;
}

/** @param {string} markdown @returns {string} */
function stripFencedCodeAndInlineCode(markdown) {
  const body = markdown.replace(/^\uFEFF/, "").replace(FRONTMATTER_RE, "");
  /** @type {string[]} */
  const proseLines = [];
  /** @type {{ char: string; len: number } | null} */
  let fence = null;

  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (!fence) {
      const fm = /^(`{3,}|~{3,})/.exec(trimmed);
      if (fm) {
        const marker = fm[1] ?? "```";
        fence = { char: marker[0] ?? "`", len: marker.length };
        proseLines.push("");
        continue;
      }
      proseLines.push(line);
    } else {
      proseLines.push("");
      if (new RegExp(`^${fence.char}{${fence.len},}\\s*$`).test(trimmed)) fence = null;
    }
  }

  const prose = proseLines.join("\n");
  let masked = "";
  for (let i = 0; i < prose.length; ) {
    const tickStart = prose.indexOf("`", i);
    if (tickStart === -1) {
      masked += prose.slice(i);
      break;
    }
    if (tickStart > i) masked += prose.slice(i, tickStart);
    let tickEnd = tickStart;
    while (tickEnd < prose.length && prose[tickEnd] === "`") tickEnd += 1;
    const marker = prose.slice(tickStart, tickEnd);
    const closeIdx = prose.indexOf(marker, tickEnd);
    if (closeIdx === -1) {
      masked += prose.slice(tickStart);
      break;
    }
    const span = prose.slice(tickStart, closeIdx + marker.length);
    masked += span.replace(/[^\n]/g, " ");
    i = closeIdx + marker.length;
  }
  return masked;
}

/** @param {string} raw @returns {string[]} */
function parseSrcsetUrls(raw) {
  /** @type {string[]} */
  const urls = [];
  for (let i = 0; i < raw.length; ) {
    while (i < raw.length && (raw[i] === "," || /\s/.test(raw[i] ?? ""))) i += 1;
    if (i >= raw.length) break;
    const start = i;
    const isData = raw.slice(i, i + 5).toLowerCase() === "data:";
    while (i < raw.length && !/\s/.test(raw[i] ?? "") && (isData || raw[i] !== ",")) i += 1;
    const candidate = raw.slice(start, i).replace(/,+$/, "");
    if (candidate) urls.push(candidate);
    while (i < raw.length && raw[i] !== ",") i += 1;
    if (raw[i] === ",") i += 1;
  }
  return urls;
}

/** @param {string} raw @returns {string | null} */
function safeDecodeUriComponent(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** @param {string} repoRelFrom @param {string} rawPath @returns {string | null} */
function resolveRepoRelative(repoRelFrom, rawPath) {
  const dir = posix.dirname(repoRelFrom.replaceAll("\\", "/"));
  const joined = dir === "." ? rawPath : posix.join(dir, rawPath);
  const norm = posix.normalize(joined);
  if (norm === ".." || norm.startsWith("../")) return null;
  return norm.replace(/\/+$/, "") || ".";
}

/** @param {string} dockerfile @returns {{ builder: string[]; runtime: string[] }} */
function parseDockerfileCopySources(dockerfile) {
  const runtimeMarker = /^FROM\s+.+\s+AS\s+runtime\s*$/m.exec(dockerfile);
  const builderBody = runtimeMarker ? dockerfile.slice(0, runtimeMarker.index) : dockerfile;
  const runtimeBody = runtimeMarker ? dockerfile.slice(runtimeMarker.index) : "";

  /** @type {string[]} */
  const builder = [];
  for (const rawLine of builderBody.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("COPY ")) continue;
    const tokens = line
      .slice("COPY ".length)
      .trim()
      .split(/\s+/)
      .filter((t) => !t.startsWith("--"));
    if (tokens.length < 2) continue;
    for (const src of tokens.slice(0, -1)) builder.push(src.replace(/\/+$/, ""));
  }

  /** @type {string[]} */
  const runtime = [];
  for (const rawLine of runtimeBody.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("COPY ")) continue;
    const rawTokens = line.slice("COPY ".length).trim().split(/\s+/);
    const fromBuilder = rawTokens.some((t) => t === "--from=builder");
    const hasOtherFrom = rawTokens.some((t) => t.startsWith("--from=") && t !== "--from=builder");
    if (hasOtherFrom) continue;
    const tokens = rawTokens.filter((t) => !t.startsWith("--"));
    if (tokens.length < 2) continue;
    for (const src of tokens.slice(0, -1)) {
      if (fromBuilder) {
        if (src.startsWith("/app/")) runtime.push(src.slice("/app/".length).replace(/\/+$/, ""));
      } else {
        runtime.push(src.replace(/\/+$/, ""));
      }
    }
  }
  return { builder, runtime };
}

/** @param {string} repoPath @param {readonly string[]} sources @returns {boolean} */
function isCoveredByCopySources(repoPath, sources) {
  for (const src of sources) {
    if (src === repoPath || src === ".") return true;
    if (src.includes("*")) {
      const escaped = src.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]+");
      if (new RegExp(`^${escaped}$`).test(repoPath)) return true;
    } else if (repoPath.startsWith(`${src}/`)) {
      return true;
    }
  }
  return false;
}

/** @param {string} repoRoot @returns {string[]} */
function collectActiveMarkdownDocs(repoRoot) {
  /** @type {Set<string>} */
  const docs = new Set();
  for (const rootDoc of ROOT_ACTIVE_DOCS) {
    if (existsSync(resolve(repoRoot, rootDoc))) docs.add(rootDoc);
  }
  for (const rel of walkFiles(resolve(repoRoot, "docs"), (d) => d === "plan" || d === "assets")) {
    if (rel.endsWith(".md")) docs.add(`docs/${rel}`);
  }
  if (existsSync(resolve(repoRoot, "packages/README.md"))) docs.add("packages/README.md");
  if (existsSync(resolve(repoRoot, "plugins/README.md"))) docs.add("plugins/README.md");
  for (const base of ["packages", "plugins", "packages/control/src/plugins"]) {
    const absBase = resolve(repoRoot, base);
    if (!existsSync(absBase) || !statSync(absBase).isDirectory()) continue;
    for (const d of readdirSync(absBase, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const rel = `${base}/${d.name}/README.md`;
      if (existsSync(resolve(repoRoot, rel))) docs.add(rel);
    }
  }
  return [...docs].sort();
}

/** @param {string} repoRoot */
export function runDocsCheck(repoRoot = DEFAULT_REPO_ROOT) {
  const root = resolve(repoRoot);
  /** @type {string[]} */
  const errors = [];

  // 1. Manifest validity
  const manifestPath = resolve(root, "docs/manifest.json");
  /** @type {import("@thermite/core/registries").DocsManifest | null} */
  let manifest = null;
  /** @type {unknown} */
  let rawManifestJson = null;
  if (!existsSync(manifestPath)) {
    errors.push("[1/manifest] Missing docs/manifest.json");
  } else {
    try {
      rawManifestJson = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest = DocsManifestSchema.parse(rawManifestJson);
      for (const entry of manifest.entries) {
        if (RETIRED_ROOT_DOCS.has(entry.repoPath)) {
          errors.push(
            `[1/manifest] Entry "${entry.slug}" references retired doc "${entry.repoPath}"`,
          );
        }
        const abs = resolve(root, entry.repoPath);
        if (!existsSync(abs) || !statSync(abs).isFile()) {
          errors.push(`[1/manifest] Entry "${entry.slug}" missing file: ${entry.repoPath}`);
        }
      }
      const registeredPaths = new Set(manifest.entries.map((e) => e.repoPath));
      for (const quadrant of ["tutorials", "how-to", "reference", "explanation"]) {
        for (const rel of walkFiles(resolve(root, "docs", quadrant))) {
          if (!rel.endsWith(".md")) continue;
          const repoPath = `docs/${quadrant}/${rel}`;
          if (!registeredPaths.has(repoPath)) {
            errors.push(
              `[1/manifest] Canonical doc "${repoPath}" is not registered in docs/manifest.json`,
            );
          }
        }
      }
    } catch (err) {
      errors.push(
        `[1/manifest] Invalid docs/manifest.json: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // 2. Active Markdown links & #heading anchors + collect screenshot references for Check 6
  const activeDocs = collectActiveMarkdownDocs(root);
  /** @type {Map<string, Set<string>>} */
  const anchorCache = new Map();
  /** @param {string} absMdFile @returns {Set<string>} */
  const getAnchors = (absMdFile) => {
    const cached = anchorCache.get(absMdFile);
    if (cached) return cached;
    const parsed = extractMarkdownAnchors(readFileSync(absMdFile, "utf8"));
    anchorCache.set(absMdFile, parsed);
    return parsed;
  };

  let checkedLinks = 0;
  /** @type {Set<string>} */
  const referencedScreenshots = new Set();

  /** @param {string} fromDoc @param {string} rawHref */
  const checkLinkTarget = (fromDoc, rawHref) => {
    const trimmed = rawHref.trim().replace(/^<|>$/g, "");
    if (!trimmed || trimmed.startsWith("/") || EXTERNAL_SCHEME_RE.test(trimmed)) return;

    const hashIdx = trimmed.indexOf("#");
    const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const rawAnchor = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : "";
    const anchor = rawAnchor ? safeDecodeUriComponent(rawAnchor) : "";
    if (anchor === null) {
      errors.push(`[2/links] ${fromDoc}: malformed percent-encoding in anchor "${trimmed}"`);
      return;
    }
    const rawPathPart = beforeHash.split("?", 1)[0] ?? "";

    checkedLinks += 1;
    if (!rawPathPart) {
      if (!anchor) return;
      const anchors = getAnchors(resolve(root, fromDoc));
      if (!anchors.has(anchor)) {
        errors.push(`[2/links] ${fromDoc}: broken same-file anchor "#${anchor}"`);
      }
      return;
    }

    const decodedPath = safeDecodeUriComponent(rawPathPart);
    if (decodedPath === null) {
      errors.push(`[2/links] ${fromDoc}: malformed percent-encoding in link "${trimmed}"`);
      return;
    }
    const resolved = resolveRepoRelative(fromDoc, decodedPath);
    if (!resolved) {
      errors.push(`[2/links] ${fromDoc}: link escapes repository root: "${trimmed}"`);
      return;
    }

    const absTarget = resolve(root, resolved);
    if (!existsSync(absTarget)) {
      errors.push(`[2/links] ${fromDoc}: broken relative link "${trimmed}" (resolved ${resolved})`);
      return;
    }

    if (anchor) {
      const targetMd = statSync(absTarget).isDirectory()
        ? resolve(absTarget, "README.md")
        : absTarget;
      if (targetMd.endsWith(".md") && existsSync(targetMd) && statSync(targetMd).isFile()) {
        const anchors = getAnchors(targetMd);
        if (!anchors.has(anchor)) {
          errors.push(
            `[2/links] ${fromDoc}: broken anchor "${trimmed}" (no heading "#${anchor}" in ${resolved})`,
          );
        }
      }
    }
  };

  /** @param {string} fromDoc @param {string} rawSrc @param {string | null} altText */
  const recordScreenshotRef = (fromDoc, rawSrc, altText) => {
    const clean = rawSrc.trim().replace(/^<|>$/g, "").split(/[?#]/, 1)[0] ?? "";
    if (!clean || clean.startsWith("/") || EXTERNAL_SCHEME_RE.test(clean)) return;
    const decoded = safeDecodeUriComponent(clean);
    if (decoded === null) {
      errors.push(`[2/links] ${fromDoc}: malformed percent-encoding in image path "${rawSrc}"`);
      return;
    }
    const resolved = resolveRepoRelative(fromDoc, decoded);
    if (!resolved) {
      errors.push(`[2/links] ${fromDoc}: relative image escapes repository root: "${rawSrc}"`);
      return;
    }
    if (!resolved.startsWith("docs/assets/screenshots/")) {
      const absOther = resolve(root, resolved);
      if (!existsSync(absOther) || !statSync(absOther).isFile()) {
        errors.push(
          `[2/links] ${fromDoc}: broken relative image "${rawSrc}" (resolved ${resolved})`,
        );
      }
      return;
    }
    referencedScreenshots.add(resolved);
    const abs = resolve(root, resolved);
    if (!existsSync(abs) || !statSync(abs).isFile() || statSync(abs).size === 0) {
      errors.push(`[6/screenshots] ${fromDoc}: missing or empty screenshot "${resolved}"`);
    }
    if (altText !== null && !altText.trim()) {
      errors.push(`[6/screenshots] ${fromDoc}: empty alt text for screenshot "${resolved}"`);
    }
  };

  for (const relDoc of activeDocs) {
    const raw = readFileSync(resolve(root, relDoc), "utf8");
    const masked = stripFencedCodeAndInlineCode(raw);

    // Markdown links (non-image)
    for (const m of masked.matchAll(
      /(?<!!)\[(?:[^[\]]|!\[[^\]]*\]\([^)]*\)|\[[^\]]*\])*\]\((<[^>]+>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/g,
    )) {
      if (m[1]) checkLinkTarget(relDoc, m[1]);
    }
    // Reference-style link definitions
    for (const m of masked.matchAll(/^\s*\[[^\]]+\]:\s*(<[^>]+>|[^\s]+)/gm)) {
      if (m[1]) checkLinkTarget(relDoc, m[1]);
    }
    // HTML <a href="...">
    for (const m of masked.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi)) {
      const href = m[1] ?? m[2] ?? "";
      if (href) checkLinkTarget(relDoc, href);
    }

    // Markdown images ![alt](dest)
    for (const m of masked.matchAll(
      /!\[([^\]]*)\]\((<[^>]+>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/g,
    )) {
      if (m[2]) recordScreenshotRef(relDoc, m[2], m[1] ?? "");
    }
    // HTML <picture>...</picture> + standalone <img> / <source>
    for (const m of masked.matchAll(
      /<source\b[^>]*?(?<![-\w])srcset\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi,
    )) {
      for (const candidate of parseSrcsetUrls(m[1] ?? m[2] ?? "")) {
        recordScreenshotRef(relDoc, candidate, null);
      }
    }
    for (const m of masked.matchAll(/<img\b([^>]*)>/gi)) {
      const attrs = m[1] ?? "";
      const srcM = /(?<![-\w])src\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
      const altM = /(?<![-\w])alt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
      const src = srcM?.[1] ?? srcM?.[2] ?? "";
      const alt = altM?.[1] ?? altM?.[2] ?? "";
      if (src) recordScreenshotRef(relDoc, src, alt);
    }
  }

  // 3. Complete package & plugin README coverage (> 200 bytes)
  let checkedReadmes = 0;
  for (const base of ["packages", "plugins", "packages/control/src/plugins"]) {
    const absBase = resolve(root, base);
    if (!existsSync(absBase) || !statSync(absBase).isDirectory()) continue;
    for (const d of readdirSync(absBase, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!d.isDirectory()) continue;
      checkedReadmes += 1;
      const rel = `${base}/${d.name}/README.md`;
      const abs = resolve(root, rel);
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        errors.push(`[3/readmes] Missing required README: ${rel}`);
      } else if (statSync(abs).size <= MIN_README_BYTES) {
        errors.push(
          `[3/readmes] README too short (${statSync(abs).size} B <= ${MIN_README_BYTES} B): ${rel}`,
        );
      }
    }
  }

  // 4. Thermy <-> deploy/Dockerfile & .dockerignore parity
  const dockerfilePath = resolve(root, "deploy/Dockerfile");
  const dockerignorePath = resolve(root, ".dockerignore");
  if (!existsSync(dockerfilePath)) {
    errors.push("[4/docker] Missing deploy/Dockerfile");
  } else {
    const dockerfile = readFileSync(dockerfilePath, "utf8");
    const { builder, runtime } = parseDockerfileCopySources(dockerfile);
    if (dockerfile.includes("packages/website")) {
      errors.push("[4/docker] deploy/Dockerfile must exclude packages/website/");
    }
    if (
      isCoveredByCopySources("packages/website/package.json", builder) ||
      isCoveredByCopySources("packages/website/package.json", runtime)
    ) {
      errors.push("[4/docker] deploy/Dockerfile COPY rules must not include packages/website/");
    }
    if (
      isCoveredByCopySources("docs/assets/probe.png", builder) ||
      isCoveredByCopySources("docs/assets/probe.png", runtime) ||
      isCoveredByCopySources("docs/assets/other/probe.webp", builder) ||
      isCoveredByCopySources("docs/assets/other/probe.webp", runtime)
    ) {
      errors.push(
        "[4/docker] deploy/Dockerfile COPY rules must not include non-screenshot docs/assets/ files (only docs/assets/screenshots is allowed)",
      );
    }
    if (!isCoveredByCopySources("docs/assets/screenshots/probe.webp", runtime)) {
      errors.push(
        "[4/docker] deploy/Dockerfile runtime stage must copy docs/assets/screenshots for Portal /docs screenshots",
      );
    }
    if (manifest) {
      for (const entry of manifest.entries) {
        if (entry.surfaces.includes("thermy") && !isCoveredByCopySources(entry.repoPath, runtime)) {
          errors.push(
            `[4/docker] deploy/Dockerfile runtime stage missing thermy manifest entry "${entry.slug}" (${entry.repoPath})`,
          );
        }
        if (entry.surfaces.includes("portal") && !isCoveredByCopySources(entry.repoPath, builder)) {
          errors.push(
            `[4/docker] deploy/Dockerfile builder stage missing portal manifest entry "${entry.slug}" (${entry.repoPath})`,
          );
        }
      }
    }
  }
  if (!existsSync(dockerignorePath)) {
    errors.push("[4/docker] Missing .dockerignore");
  } else {
    const ignoreLines = new Set(
      readFileSync(dockerignorePath, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim()),
    );
    for (const req of [
      "packages/website",
      "docs/assets/*",
      "docs/assets/screenshots/*",
      "!docs/assets/screenshots/*.webp",
    ]) {
      if (!ignoreLines.has(req)) {
        errors.push(`[4/docker] .dockerignore must contain "${req}"`);
      }
    }
    if (
      !ignoreLines.has("!docs/assets/screenshots") &&
      !ignoreLines.has("!docs/assets/screenshots/")
    ) {
      errors.push('[4/docker] .dockerignore must allow "!docs/assets/screenshots"');
    }
    for (const forbidden of ["!docs/assets/*", "!docs/assets/**", "!docs/assets/screenshots/*"]) {
      if (ignoreLines.has(forbidden)) {
        errors.push(`[4/docker] .dockerignore must not include overly broad rule "${forbidden}"`);
      }
    }
  }

  // 5. Valid thermite.yaml doc examples
  let checkedYamlBlocks = 0;
  for (const rel of walkFiles(resolve(root, "docs"), (d) => d === "plan" || d === "assets")) {
    if (!rel.endsWith(".md")) continue;
    const relDoc = `docs/${rel}`;
    const lines = readFileSync(resolve(root, relDoc), "utf8").split(/\r?\n/);
    /** @type {{ char: string; len: number; info: string; startLine: number; body: string[] } | null} */
    let block = null;
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? "";
      const trimmed = line.trimStart();
      if (!block) {
        const m = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
        if (m) {
          const marker = m[1] ?? "```";
          block = {
            char: marker[0] ?? "`",
            len: marker.length,
            info: (m[2] ?? "").trim(),
            startLine: idx + 1,
            body: [],
          };
        }
      } else if (new RegExp(`^${block.char}{${block.len},}\\s*$`).test(trimmed)) {
        const isTagged = /\bthermite-validate\b/i.test(block.info);
        const isFullYamlTitle =
          relDoc !== "docs/reference/campaign-yaml.md" &&
          /^(?:yaml|yml)\b/i.test(block.info) &&
          /\btitle=(?:"thermite\.yaml"|'thermite\.yaml')/i.test(block.info);
        if (isTagged || isFullYamlTitle) {
          checkedYamlBlocks += 1;
          const res = parseCampaignYaml(block.body.join("\n"), { strict: true });
          if (!res.valid || res.errors.length > 0) {
            const detail = res.errors.join("; ");
            errors.push(
              `[5/yaml] ${relDoc}:${block.startLine}: invalid thermite.yaml example: ${detail}`,
            );
          }
        }
        block = null;
      } else {
        block.body.push(line);
      }
    }
  }

  // 6. Screenshot asset integrity (budgets + 0 orphans)
  const screenshotsDir = resolve(root, "docs/assets/screenshots");
  const diskScreenshots = walkFiles(screenshotsDir).map((rel) => `docs/assets/screenshots/${rel}`);
  let totalScreenshotBytes = 0;
  for (const relShot of diskScreenshots) {
    const shotName = relShot.slice("docs/assets/screenshots/".length);
    if (!SAFE_SCREENSHOT_NAME_RE.test(shotName)) {
      errors.push(
        `[6/screenshots] Screenshot filename must match /^[a-z0-9][a-z0-9-]*\\.webp$/: ${relShot}`,
      );
    }
    const size = statSync(resolve(root, relShot)).size;
    totalScreenshotBytes += size;
    if (size === 0) {
      errors.push(`[6/screenshots] Empty screenshot file: ${relShot}`);
    }
    const isMobile = /-mobile\.[a-z0-9]+$/i.test(relShot);
    const limit = isMobile ? MAX_MOBILE_SCREENSHOT_BYTES : MAX_DESKTOP_SCREENSHOT_BYTES;
    if (size > limit) {
      errors.push(
        `[6/screenshots] Screenshot exceeds ${isMobile ? "60 KiB mobile" : "120 KiB desktop"} budget (${(size / 1024).toFixed(1)} KiB): ${relShot}`,
      );
    }
    if (!referencedScreenshots.has(relShot)) {
      errors.push(`[6/screenshots] Unreferenced orphan screenshot: ${relShot}`);
    }
  }
  if (totalScreenshotBytes > MAX_TOTAL_SCREENSHOT_BYTES) {
    errors.push(
      `[6/screenshots] Total screenshot size ${(totalScreenshotBytes / (1024 * 1024)).toFixed(2)} MiB exceeds 3.00 MiB budget`,
    );
  }

  // 7. Zero stale legacy site paths across scoped active paths
  /** @type {Set<string>} */
  const staleScanFiles = new Set(activeDocs);
  for (const gov of GOVERNANCE_ACTIVE_DOCS) {
    if (existsSync(resolve(root, gov))) staleScanFiles.add(gov);
  }
  for (const rel of walkFiles(resolve(root, "scripts"))) staleScanFiles.add(`scripts/${rel}`);
  for (const rel of walkFiles(resolve(root, ".github"))) staleScanFiles.add(`.github/${rel}`);

  for (const rel of [...staleScanFiles].sort()) {
    const text = readFileSync(resolve(root, rel), "utf8");
    if (text.includes(LEGACY_SITE_TOKEN)) {
      errors.push(`[7/legacy-site] Stale "${LEGACY_SITE_TOKEN}" reference in ${rel}`);
    }
  }

  // 8. Strict product-doc manifest boundary, Website <-> Portal parity & depth-3 API schema descriptions
  // 8a. Raw manifest inspection catches forbidden Packages/Project sections and internal paths directly
  if (
    rawManifestJson &&
    typeof rawManifestJson === "object" &&
    Array.isArray(/** @type {{ entries?: unknown }} */ (rawManifestJson).entries)
  ) {
    for (const rawEntry of /** @type {{ entries: unknown[] }} */ (rawManifestJson).entries) {
      if (!rawEntry || typeof rawEntry !== "object") continue;
      const e = /** @type {Record<string, unknown>} */ (rawEntry);
      const slug = typeof e.slug === "string" ? e.slug : "<unknown>";
      const section = typeof e.section === "string" ? e.section : "";
      const repoPath = typeof e.repoPath === "string" ? e.repoPath : "";
      const lowerRepo = repoPath.toLowerCase();
      if (FORBIDDEN_MANIFEST_SECTIONS.has(section)) {
        errors.push(
          `[8/parity] Entry "${slug}" uses forbidden repo-internal section "${section}" in docs/manifest.json`,
        );
      }
      if (lowerRepo === "docs/plan" || lowerRepo.startsWith("docs/plan/")) {
        errors.push(
          `[8/parity] Entry "${slug}" mounts internal planning doc "${repoPath}" in docs/manifest.json`,
        );
      }
      if (
        (lowerRepo === "packages" || lowerRepo.startsWith("packages/")) &&
        !BUNDLED_PLUGIN_README_RE.test(lowerRepo)
      ) {
        errors.push(
          `[8/parity] Entry "${slug}" mounts package doc "${repoPath}" in docs/manifest.json (only bundled plugin READMEs are allowed)`,
        );
      }
      if (FORBIDDEN_MANIFEST_REPO_PATHS.has(lowerRepo)) {
        errors.push(
          `[8/parity] Entry "${slug}" mounts excluded repo-level doc "${repoPath}" in docs/manifest.json`,
        );
      }
    }
  }

  // 8b. Strict two-part Website <-> Portal parity & Thermy superset
  if (manifest) {
    /** @type {Set<string>} */
    const websiteGuideSlugs = new Set();
    /** @type {Set<string>} */
    const portalGuideSlugs = new Set();
    /** @type {Set<string>} */
    const portalPluginSlugs = new Set();

    for (const entry of manifest.entries) {
      const onWebsite = entry.surfaces.includes("website");
      const onPortal = entry.surfaces.includes("portal");
      const onThermy = entry.surfaces.includes("thermy");

      if (onWebsite) {
        if (!PRODUCT_GUIDE_SECTIONS.has(entry.section)) {
          errors.push(
            `[8/parity] Website entry "${entry.slug}" must belong to a 4-section product guide (got "${entry.section}")`,
          );
        } else {
          websiteGuideSlugs.add(entry.slug);
        }
      }

      if (onPortal) {
        if (!onThermy) {
          errors.push(
            `[8/parity] Portal entry "${entry.slug}" must also be indexed on thermy surface`,
          );
        }
        if (PRODUCT_GUIDE_SECTIONS.has(entry.section)) {
          portalGuideSlugs.add(entry.slug);
        } else if (entry.section === "Plugins") {
          const lowerRepo = entry.repoPath.toLowerCase();
          if (!entry.websitePath) {
            errors.push(
              `[8/parity] Portal plugin entry "${entry.slug}" is missing required websitePath`,
            );
          } else if (lowerRepo === "plugins/readme.md") {
            if (entry.websitePath !== "/plugins/") {
              errors.push(
                `[8/parity] Portal plugins overview "${entry.slug}" must set websitePath "/plugins/" (got "${entry.websitePath}")`,
              );
            }
          } else {
            const pathMatch = PLUGIN_WEBSITE_PATH_RE.exec(entry.websitePath);
            if (!pathMatch?.[1]) {
              errors.push(
                `[8/parity] Portal plugin entry "${entry.slug}" websitePath "${entry.websitePath}" must match /plugins/<slug>/`,
              );
            } else {
              const pluginSlug = pathMatch[1];
              const repoMatch =
                EXTERNAL_PLUGIN_README_RE.exec(lowerRepo) ??
                BUNDLED_PLUGIN_README_RE.exec(lowerRepo);
              if (!repoMatch?.[1] || repoMatch[1] !== pluginSlug) {
                errors.push(
                  `[8/parity] Portal plugin entry "${entry.slug}" websitePath "${entry.websitePath}" does not match repoPath "${entry.repoPath}"`,
                );
              }
              portalPluginSlugs.add(pluginSlug);
            }
          }
        } else {
          errors.push(
            `[8/parity] Entry "${entry.slug}" in section "${entry.section}" must not be mounted on portal surface`,
          );
        }
      }
    }

    for (const slug of websiteGuideSlugs) {
      if (!portalGuideSlugs.has(slug)) {
        errors.push(`[8/parity] Website guide "${slug}" is missing from portal surface`);
      }
    }
    for (const slug of portalGuideSlugs) {
      if (!websiteGuideSlugs.has(slug)) {
        errors.push(`[8/parity] Portal guide "${slug}" is missing from website surface`);
      }
    }

    const diskPluginSlugs = discoverDiskOssPluginSlugs(root);
    for (const slug of diskPluginSlugs) {
      if (!portalPluginSlugs.has(slug)) {
        errors.push(
          `[8/parity] OSS plugin "${slug}" on disk is missing a portal entry with websitePath "/plugins/${slug}/" in docs/manifest.json`,
        );
      }
    }
    for (const slug of portalPluginSlugs) {
      if (!diskPluginSlugs.has(slug)) {
        errors.push(
          `[8/parity] Portal plugin websitePath "/plugins/${slug}/" has no matching OSS plugin directory on disk`,
        );
      }
    }
  }

  // 8c. 100% depth-3 input property .describe() coverage & zero readOnly: true across all 146 default-on actions
  const allDefaultActions = [...CORE_ACTIONS, ...BUNDLED_PLUGIN_ACTION_SPECS];
  let checkedApiInputFields = 0;
  for (const def of allDefaultActions) {
    const inputSchema = actionInputJsonSchema(def, { stripDollarSchema: true });
    /** @type {string[]} */
    const readOnlyHits = [];
    findReadOnlySchemaNoise(inputSchema, def.name, readOnlyHits);
    for (const hit of readOnlyHits) {
      errors.push(
        `[8/api-schema] Action "${def.name}" sanitized input schema contains readOnly: true at ${hit}`,
      );
    }
    /** @type {string[]} */
    const missingDescs = [];
    checkedApiInputFields += collectUndescribedInputProperties(
      inputSchema,
      1,
      3,
      def.name,
      missingDescs,
    );
    for (const miss of missingDescs) {
      errors.push(`[8/api-schema] Missing .describe() on input field ${miss}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      manifestEntries: manifest?.entries.length ?? 0,
      checkedDocs: activeDocs.length,
      checkedLinks,
      checkedReadmes,
      checkedYamlBlocks,
      checkedScreenshots: diskScreenshots.length,
      totalScreenshotBytes,
      checkedApiActions: allDefaultActions.length,
      checkedApiInputFields,
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  const args = process.argv.slice(2);
  const rootFlagIdx = args.indexOf("--repo-root");
  const targetRoot =
    rootFlagIdx >= 0 && args[rootFlagIdx + 1]
      ? resolve(args[rootFlagIdx + 1] ?? "")
      : DEFAULT_REPO_ROOT;
  const jsonMode = args.includes("--json");
  const start = performance.now();
  const result = runDocsCheck(targetRoot);
  const elapsedMs = Math.round(performance.now() - start);
  if (jsonMode) {
    console.log(JSON.stringify({ ...result, elapsedMs }));
    process.exit(result.ok ? 0 : 1);
  }
  if (!result.ok) {
    console.error(`check-docs: failed with ${result.errors.length} error(s):`);
    for (const err of result.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  const s = result.summary;
  const mb = (s.totalScreenshotBytes / (1024 * 1024)).toFixed(2);
  console.log(
    `check-docs: ok (${s.manifestEntries} manifest, ${s.checkedDocs} docs, ${s.checkedLinks} links, ${s.checkedReadmes} READMEs, ${s.checkedYamlBlocks} YAML, ${s.checkedScreenshots} shots [${mb} MiB], ${s.checkedApiActions} actions / ${s.checkedApiInputFields} depth-3 fields, ${elapsedMs}ms)`,
  );
}
