// @ts-check
// Check the built website tree: HTML links/srcset, Markdown twins, Zod registry schemas,
// static OpenAPI/Catalog parity, Cloudflare _headers, and Thermy external doc links.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { API_RESOURCE_GROUPS, CORE_ACTIONS } from "@thermite/core/api";
import {
  PluginsRegistryV1Schema,
  ReleasesRegistryV1Schema,
  TemplatesRegistryV1Schema,
  THERMY_EXTERNAL_DOCS_LINKS,
} from "@thermite/core/registries";
import { parse } from "parse5";
import {
  HEADERS_REL,
  resolveDefaultRegistryTargets,
  validateCloudflareHeaders,
} from "./generate-registries.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, "..");
const SITE_ORIGIN = "https://usethermite.com";

/** @param {string} raw @returns {string[]} */
export function parseSrcsetUrls(raw) {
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
    if (raw[i] === ",") {
      i += 1;
      continue;
    }
    while (i < raw.length && raw[i] !== ",") i += 1;
    if (raw[i] === ",") i += 1;
  }
  return urls;
}

/** @param {unknown} node @param {Set<string>} ids @param {string} from @param {Array<[string, string]>} links */
function visit(node, ids, from, links) {
  if (!node || typeof node !== "object") return;
  const rec =
    /** @type {{ attrs?: Array<{ name: string; value: string }>; childNodes?: unknown[] }} */ (
      node
    );
  for (const { name, value } of rec.attrs ?? []) {
    if (name === "id") ids.add(value);
    if (["src", "href", "poster"].includes(name)) links.push([from, value]);
    if (name === "srcset") {
      for (const candidate of parseSrcsetUrls(value)) links.push([from, candidate]);
    }
  }
  for (const child of rec.childNodes ?? []) visit(child, ids, from, links);
}

/** @param {(name: string) => string} read @param {string} relPath @returns {unknown} */
function readJson(read, relPath) {
  try {
    return JSON.parse(read(relPath));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in out/${relPath}: ${msg}`);
  }
}

/**
 * @param {(name: string) => string} read
 * @param {string} relPath
 * @param {{ safeParse: (v: unknown) => { success: boolean; error?: { issues: Array<{ path: PropertyKey[]; message: string }> } } }} schema
 */
function validateRegistry(read, relPath, schema) {
  const res = schema.safeParse(readJson(read, relPath));
  if (!res.success) {
    const details = (res.error?.issues ?? [])
      .map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`Schema validation failed for out/${relPath}: ${details}`);
  }
}

/** @param {(name: string) => string} read */
function validateApiJsonOutputs(read) {
  const openApi = /** @type {Record<string, unknown>} */ (readJson(read, "api/openapi.json"));
  if (!openApi || typeof openApi !== "object" || Array.isArray(openApi)) {
    throw new Error("out/api/openapi.json must be a JSON object");
  }
  if (typeof openApi.openapi !== "string" || !openApi.openapi.startsWith("3.")) {
    throw new Error(`out/api/openapi.json has invalid openapi version: ${String(openApi.openapi)}`);
  }
  const paths =
    openApi.paths && typeof openApi.paths === "object" && !Array.isArray(openApi.paths)
      ? /** @type {Record<string, Record<string, { operationId?: unknown }>>} */ (openApi.paths)
      : null;
  if (!paths) throw new Error("out/api/openapi.json is missing paths object");
  for (const def of CORE_ACTIONS) {
    const oaPath = def.http.path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{$1}");
    const op = paths[oaPath]?.[def.http.method.toLowerCase()];
    if (!op || op.operationId !== def.name) {
      throw new Error(
        `out/api/openapi.json missing or mismatched operation for "${def.name}" (${def.http.method} ${oaPath})`,
      );
    }
  }

  const catalog = /** @type {Record<string, unknown>} */ (readJson(read, "api/catalog.json"));
  const actions = catalog && Array.isArray(catalog.actions) ? catalog.actions : null;
  if (!actions || actions.length !== CORE_ACTIONS.length) {
    throw new Error(
      `out/api/catalog.json action count mismatch: expected ${CORE_ACTIONS.length}, found ${actions ? actions.length : "non-array"}`,
    );
  }
  for (let i = 0; i < CORE_ACTIONS.length; i += 1) {
    const expected = CORE_ACTIONS[i]?.name ?? "";
    const entry = actions[i];
    const actual =
      entry &&
      typeof entry === "object" &&
      typeof (/** @type {{ name?: unknown }} */ (entry).name) === "string"
        ? /** @type {{ name: string }} */ (entry).name
        : "";
    if (actual !== expected) {
      throw new Error(
        `out/api/catalog.json action mismatch at ${i}: expected "${expected}", found "${actual}"`,
      );
    }
  }
  const summary =
    catalog.summary && typeof catalog.summary === "object"
      ? /** @type {{ totalActions?: unknown }} */ (catalog.summary)
      : null;
  if (summary?.totalActions !== CORE_ACTIONS.length) {
    throw new Error(
      `out/api/catalog.json summary.totalActions mismatch: expected ${CORE_ACTIONS.length}, found ${String(summary?.totalActions)}`,
    );
  }
  const coreGroupIds = new Set(
    (Array.isArray(catalog.groups) ? catalog.groups : [])
      .filter(
        (g) =>
          g &&
          typeof g === "object" &&
          /** @type {{ core?: unknown }} */ (g).core === true &&
          typeof (/** @type {{ id?: unknown }} */ (g).id) === "string",
      )
      .map((g) => /** @type {{ id: string }} */ (g).id),
  );
  for (const group of API_RESOURCE_GROUPS) {
    if (!coreGroupIds.has(group.id)) {
      throw new Error(`out/api/catalog.json is missing core resource group "${group.id}"`);
    }
  }
}

/** @param {{ repoDir?: string; outDir?: string }} [opts] */
export function checkWebsite(opts = {}) {
  const repo = resolve(opts.repoDir ?? DEFAULT_REPO_ROOT);
  const out = resolve(opts.outDir ?? resolve(repo, "out"));
  const files = new Set(
    readdirSync(out, { recursive: true })
      .map((entry) => String(entry).replaceAll("\\", "/"))
      .filter((name) => statSync(resolve(out, name)).isFile()),
  );
  /** @type {Map<string, Set<string>>} */
  const html = new Map();
  /** @type {Array<[string, string]>} */
  const links = [];
  /** @param {string} name */
  const read = (name) => readFileSync(resolve(out, name), "utf8");

  for (const file of files) {
    if (!file.endsWith(".html")) continue;
    /** @type {Set<string>} */
    const ids = new Set();
    visit(parse(read(file)), ids, file, links);
    html.set(file, ids);
    if (
      (file.startsWith("docs/") || file.startsWith("api/") || /^examples\/[^/]+\//.test(file)) &&
      file.endsWith("/index.html")
    ) {
      links.push([file, `/${file.replace(/\/index\.html$/, ".md")}`]);
    }
  }

  for (const file of [
    "404.html",
    "_headers",
    "_redirects",
    "llms.txt",
    "llms-small.txt",
    "llms-full.txt",
    "_llms-txt/docs.txt",
    "_llms-txt/api.txt",
    "pagefind/pagefind.js",
    "pagefind/pagefind-entry.json",
    "sitemap-index.xml",
    "agent-setup.txt",
    "setup.sh",
    "join.sh",
    "plugins/registry.json",
    "examples/registry.json",
    "releases.json",
    "api/cli/index.html",
    "api/cli.md",
    "api/openapi.json",
    "api/catalog.json",
  ]) {
    if (!files.has(file) || !statSync(resolve(out, file)).size)
      throw new Error(`Missing or empty output: ${file}`);
  }

  validateRegistry(read, "examples/registry.json", TemplatesRegistryV1Schema);
  validateRegistry(read, "plugins/registry.json", PluginsRegistryV1Schema);
  validateRegistry(read, "releases.json", ReleasesRegistryV1Schema);
  validateApiJsonOutputs(read);

  const registryTargets = resolveDefaultRegistryTargets();
  for (const target of registryTargets) {
    if (!files.has(target.repoRelPath)) {
      throw new Error(
        `Missing published registry output for ${target.key}: out/${target.repoRelPath}`,
      );
    }
  }
  const headerErrors = validateCloudflareHeaders(repo, registryTargets);
  const sourceHeadersPath = resolve(repo, HEADERS_REL);
  if (!existsSync(sourceHeadersPath)) {
    headerErrors.push(`Missing source headers file: ${HEADERS_REL}`);
  } else if (read("_headers") !== readFileSync(sourceHeadersPath, "utf8")) {
    headerErrors.push(`out/_headers does not match ${HEADERS_REL}`);
  }
  if (headerErrors.length > 0) {
    throw new Error(`Cloudflare _headers validation failed:\n${headerErrors.join("\n")}`);
  }

  for (const [key, rawUrl] of Object.entries(THERMY_EXTERNAL_DOCS_LINKS)) {
    const parsed = new URL(rawUrl);
    if (parsed.origin === SITE_ORIGIN) {
      links.push([`THERMY_EXTERNAL_DOCS_LINKS.${key}`, `${parsed.pathname}${parsed.hash}`]);
    }
  }

  for (const device of ["wide", "phone"]) {
    for (const scene of ["build", "access", "run", "inbox"]) {
      for (const asset of ["clip.webm", "poster.png"]) {
        links.push(["thermy/index.html", `/media/${device}-${scene}-${asset}`]);
      }
    }
  }

  for (const row of read("_redirects").trim().split("\n")) {
    if (!row || row.startsWith("#")) continue;
    const dest = row.split(/\s+/)[1];
    if (dest) links.push(["_redirects", dest]);
  }

  /** @type {Set<string>} */
  const missing = new Set();
  for (const [from, href] of links) {
    const url = new URL(href, `${SITE_ORIGIN}/${from}`);
    if (url.origin !== SITE_ORIGIN) continue;
    if (from === "404.html" && url.pathname === "/404/") continue; // Starlight's canonical URL for the flat error document
    const dest =
      decodeURIComponent(url.pathname.slice(1)) + (url.pathname.endsWith("/") ? "index.html" : "");
    const fragment = decodeURIComponent(url.hash.slice(1));
    if (!files.has(dest) || (fragment && html.has(dest) && !html.get(dest)?.has(fragment))) {
      missing.add(`${from} → ${href}`);
    }
  }
  if (missing.size) throw new Error(`Broken website links:\n${[...missing].join("\n")}`);
  console.log(
    `Verified ${html.size} HTML pages, local links, srcset, Markdown, registries, API JSONs, _headers, search, exports and downloads.`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  checkWebsite();
}
