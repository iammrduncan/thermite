// @ts-check
// Check the built website tree: HTML links/srcset, Markdown twins, Zod registry schemas,
// static OpenAPI/Catalog parity (all 146 Core + Bundled Plugin actions, sanitized inputs),
// compact llms-small.txt budget, top-nav /api/ + aria-current, Cloudflare _headers,
// and Thermy external doc links.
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
import { BUNDLED_PLUGIN_ACTION_SPECS } from "../packages/control/src/plugins/bundled-action-specs.ts";
import { ogImageRelPathForHtmlFile } from "../packages/website/src/og.mjs";
import {
  HEADERS_REL,
  resolveDefaultRegistryTargets,
  validateCloudflareHeaders,
} from "./generate-registries.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, "..");
const SITE_ORIGIN = "https://usethermite.com";

/** Strict ceiling for `out/llms-small.txt` (150 KiB). */
export const MAX_LLMS_SMALL_BYTES = 150 * 1024;

const EXPECTED_API_ACTIONS = [...CORE_ACTIONS, ...BUNDLED_PLUGIN_ACTION_SPECS];
const EXPECTED_BUNDLED_GROUPS = ["thermy", "notebooks", "nats", "web", "dashboards", "git-sync"];
const EXPECTED_COMMERCIAL_SLUGS = [
  "auth-users",
  "dashboards-pro",
  "distill-sft",
  "auth-sso",
  "audit-siem",
  "compute-k8s",
];
const EXPECTED_PLUGIN_FILTERS = ["all", "bundled", "community", "pro", "enterprise"];
const EXPECTED_HOME_PROVIDERS = [
  "Anthropic Claude",
  "OpenAI",
  "OpenRouter",
  "Ollama",
  "llama.cpp",
  "vLLM",
];
const LITERAL_SCHEMA_KEYS = new Set(["enum", "required", "const", "default", "examples"]);
const SCHEMA_MAP_KEYS = new Set(["properties", "$defs", "definitions", "patternProperties"]);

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

/**
 * Recursively inspects a JSON Schema for leaked `readOnly: true` or `MAX/MIN_SAFE_INTEGER`.
 * @param {unknown} node
 * @param {string} path
 * @param {{ checkReadOnly: boolean; hits: string[] }} state
 */
function scanSchemaLeaks(node, path, state) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      scanSchemaLeaks(node[i], `${path}[${i}]`, state);
    }
    return;
  }
  const obj = /** @type {Record<string, unknown>} */ (node);
  for (const [k, v] of Object.entries(obj)) {
    if (state.checkReadOnly && k === "readOnly" && v === true) {
      state.hits.push(`readOnly:true at ${path}`);
    }
    if (k === "maximum" && v === Number.MAX_SAFE_INTEGER) {
      state.hits.push(`MAX_SAFE_INTEGER at ${path}`);
    }
    if (k === "minimum" && v === Number.MIN_SAFE_INTEGER) {
      state.hits.push(`MIN_SAFE_INTEGER at ${path}`);
    }
    if (SCHEMA_MAP_KEYS.has(k) && v && typeof v === "object" && !Array.isArray(v)) {
      for (const [pk, pv] of Object.entries(/** @type {Record<string, unknown>} */ (v))) {
        scanSchemaLeaks(pv, `${path}.${pk}`, state);
      }
      continue;
    }
    if (LITERAL_SCHEMA_KEYS.has(k)) continue;
    scanSchemaLeaks(v, `${path}.${k}`, state);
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
      ? /** @type {Record<string, Record<string, Record<string, unknown>>>} */ (openApi.paths)
      : null;
  if (!paths) throw new Error("out/api/openapi.json is missing paths object");

  /** @type {string[]} */
  const openApiLeaks = [];
  for (const def of EXPECTED_API_ACTIONS) {
    const oaPath = def.http.path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{$1}");
    const op = paths[oaPath]?.[def.http.method.toLowerCase()];
    if (!op || op.operationId !== def.name) {
      throw new Error(
        `out/api/openapi.json missing or mismatched operation for "${def.name}" (${def.http.method} ${oaPath})`,
      );
    }
    if (Array.isArray(op.parameters)) {
      scanSchemaLeaks(op.parameters, `openapi:${def.name}.parameters`, {
        checkReadOnly: true,
        hits: openApiLeaks,
      });
    }
    if (op.requestBody) {
      scanSchemaLeaks(op.requestBody, `openapi:${def.name}.requestBody`, {
        checkReadOnly: true,
        hits: openApiLeaks,
      });
    }
    if (op.responses) {
      scanSchemaLeaks(op.responses, `openapi:${def.name}.responses`, {
        checkReadOnly: false,
        hits: openApiLeaks,
      });
    }
  }
  if (openApiLeaks.length > 0) {
    throw new Error(
      `out/api/openapi.json contains unsanitized schema noise:\n${openApiLeaks.slice(0, 10).join("\n")}`,
    );
  }

  const catalog = /** @type {Record<string, unknown>} */ (readJson(read, "api/catalog.json"));
  const actions = catalog && Array.isArray(catalog.actions) ? catalog.actions : null;
  if (!actions || actions.length !== EXPECTED_API_ACTIONS.length) {
    throw new Error(
      `out/api/catalog.json action count mismatch: expected ${EXPECTED_API_ACTIONS.length}, found ${actions ? actions.length : "non-array"}`,
    );
  }
  /** @type {string[]} */
  const catalogLeaks = [];
  for (let i = 0; i < EXPECTED_API_ACTIONS.length; i += 1) {
    const expected = EXPECTED_API_ACTIONS[i]?.name ?? "";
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
    const rec = /** @type {Record<string, unknown>} */ (entry);
    scanSchemaLeaks(rec.inputSchema, `catalog:${expected}.inputSchema`, {
      checkReadOnly: true,
      hits: catalogLeaks,
    });
    scanSchemaLeaks(rec.outputSchema, `catalog:${expected}.outputSchema`, {
      checkReadOnly: false,
      hits: catalogLeaks,
    });
  }
  if (catalogLeaks.length > 0) {
    throw new Error(
      `out/api/catalog.json contains unsanitized schema noise:\n${catalogLeaks.slice(0, 10).join("\n")}`,
    );
  }

  const summary =
    catalog.summary && typeof catalog.summary === "object"
      ? /** @type {{ totalActions?: unknown }} */ (catalog.summary)
      : null;
  if (summary?.totalActions !== EXPECTED_API_ACTIONS.length) {
    throw new Error(
      `out/api/catalog.json summary.totalActions mismatch: expected ${EXPECTED_API_ACTIONS.length}, found ${String(summary?.totalActions)}`,
    );
  }
  const allGroupIds = new Set(
    (Array.isArray(catalog.groups) ? catalog.groups : [])
      .filter(
        (g) =>
          g &&
          typeof g === "object" &&
          typeof (/** @type {{ id?: unknown }} */ (g).id) === "string",
      )
      .map((g) => /** @type {{ id: string }} */ (g).id),
  );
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
  for (const pluginGroup of EXPECTED_BUNDLED_GROUPS) {
    if (!allGroupIds.has(pluginGroup)) {
      throw new Error(`out/api/catalog.json is missing bundled plugin group "${pluginGroup}"`);
    }
  }
}

/**
 * Extracts anchor elements inside the first matching `<nav>` tag from parsed HTML.
 * @param {unknown} root
 * @param {string} navClass
 * @returns {Array<{ href: string; ariaCurrent: string | null }>}
 */
function findNavAnchors(root, navClass) {
  /** @type {Array<{ href: string; ariaCurrent: string | null }>} */
  const anchors = [];
  /** @param {unknown} node @param {boolean} inTargetNav */
  const walk = (node, inTargetNav) => {
    if (!node || typeof node !== "object") return;
    const rec =
      /** @type {{ tagName?: string; attrs?: Array<{ name: string; value: string }>; childNodes?: unknown[] }} */ (
        node
      );
    let inside = inTargetNav;
    if (rec.tagName === "nav") {
      const cls = rec.attrs?.find((a) => a.name === "class")?.value ?? "";
      const ariaLabel = rec.attrs?.find((a) => a.name === "aria-label")?.value ?? "";
      if (navClass ? cls.split(/\s+/).includes(navClass) : ariaLabel === "Main") {
        inside = true;
      }
    }
    if (inside && rec.tagName === "a") {
      const href = rec.attrs?.find((a) => a.name === "href")?.value ?? "";
      const ariaCurrent = rec.attrs?.find((a) => a.name === "aria-current")?.value ?? null;
      anchors.push({ href, ariaCurrent });
    }
    for (const child of rec.childNodes ?? []) walk(child, inside);
  };
  walk(root, false);
  return anchors;
}

/** @param {(name: string) => string} read */
function validateTopNavAndAriaCurrent(read) {
  const homeNav = findNavAnchors(parse(read("index.html")), "");
  if (!homeNav.some((a) => a.href === "/api/")) {
    throw new Error('Top navigation on out/index.html is missing the "/api/" link');
  }

  const docsNav = findNavAnchors(parse(read("docs/index.html")), "main-links");
  const docsApiLink = docsNav.find((a) => a.href === "/api/");
  const docsDocsLink = docsNav.find((a) => a.href === "/docs/");
  if (!docsApiLink) {
    throw new Error('Starlight top navigation on out/docs/index.html is missing the "/api/" link');
  }
  if (docsDocsLink?.ariaCurrent !== "page" || docsApiLink.ariaCurrent === "page") {
    throw new Error(
      `Unexpected aria-current on out/docs/index.html (Docs=${String(docsDocsLink?.ariaCurrent)}, API=${String(docsApiLink.ariaCurrent)})`,
    );
  }

  const apiNav = findNavAnchors(parse(read("api/index.html")), "main-links");
  const apiApiLink = apiNav.find((a) => a.href === "/api/");
  const apiDocsLink = apiNav.find((a) => a.href === "/docs/");
  if (!apiApiLink) {
    throw new Error('Starlight top navigation on out/api/index.html is missing the "/api/" link');
  }
  if (apiApiLink.ariaCurrent !== "page" || apiDocsLink?.ariaCurrent === "page") {
    throw new Error(
      `Unexpected aria-current on out/api/index.html (Docs=${String(apiDocsLink?.ariaCurrent)}, API=${String(apiApiLink.ariaCurrent)})`,
    );
  }
}

/**
 * Validates `/plugins/` directory tier filter & OSS-first ordering, all 20 OSS plugin pages'
 * rendered operator README HTML, bundled plugin `/api/` links, all 6 commercial plugin technical
 * specifications, `/pricing/` cross-links, Homepage clarity, and `llms-full.txt` plugin coverage.
 * @param {(name: string) => string} read
 * @param {Set<string>} files
 */
function validatePluginsPricingHomeAndLlms(read, files) {
  const pluginsReg = PluginsRegistryV1Schema.parse(readJson(read, "plugins/registry.json"));

  // 1. `/plugins/` directory: 5 tier filters + OSS-first ordering
  if (!files.has("plugins/index.html")) {
    throw new Error("Missing generated plugin directory page: out/plugins/index.html");
  }
  const dirDoc = parse(read("plugins/index.html"));
  /** @type {string[]} */
  const filterValues = [];
  /** @type {Array<{ href: string; tier: string }>} */
  const pluginCards = [];
  /** @param {unknown} node */
  const walkDir = (node) => {
    if (!node || typeof node !== "object") return;
    const rec =
      /** @type {{ tagName?: string; attrs?: Array<{ name: string; value: string }>; childNodes?: unknown[] }} */ (
        node
      );
    if (rec.tagName === "button") {
      const df = rec.attrs?.find((a) => a.name === "data-filter")?.value;
      if (df) filterValues.push(df);
    }
    if (rec.tagName === "a") {
      const cls = rec.attrs?.find((a) => a.name === "class")?.value ?? "";
      if (cls.split(/\s+/).includes("plug")) {
        const href = rec.attrs?.find((a) => a.name === "href")?.value ?? "";
        const tier = rec.attrs?.find((a) => a.name === "data-tier")?.value ?? "";
        pluginCards.push({ href, tier });
      }
    }
    for (const child of rec.childNodes ?? []) walkDir(child);
  };
  walkDir(dirDoc);

  for (const expectedFilter of EXPECTED_PLUGIN_FILTERS) {
    if (!filterValues.includes(expectedFilter)) {
      throw new Error(
        `out/plugins/index.html is missing tier filter "${expectedFilter}" (found: ${filterValues.join(", ")})`,
      );
    }
  }
  if (filterValues.includes("optional")) {
    throw new Error(
      'out/plugins/index.html still exposes misleading "optional" filter instead of Community (Apache 2.0) / Pro / Enterprise',
    );
  }
  if (pluginCards.length !== pluginsReg.plugins.length) {
    throw new Error(
      `out/plugins/index.html card count mismatch: expected ${pluginsReg.plugins.length}, found ${pluginCards.length}`,
    );
  }
  /** @type {Record<string, number>} */
  const tierOrder = { bundled: 0, community: 1, pro: 2, enterprise: 3 };
  let maxRankSeen = -1;
  for (const card of pluginCards) {
    const rank = tierOrder[card.tier];
    if (rank === undefined) {
      throw new Error(
        `out/plugins/index.html card "${card.href}" has invalid data-tier "${card.tier}"`,
      );
    }
    if (rank < maxRankSeen) {
      throw new Error(
        `out/plugins/index.html is not sorted OSS-first (Bundled -> Community -> Pro -> Enterprise): saw "${card.tier}" (${card.href}) after higher-tier card`,
      );
    }
    maxRankSeen = rank;
  }

  // 2. Every `/plugins/<slug>/` page: full operator README HTML for 20 OSS + rich specs for 6 commercial
  for (const p of pluginsReg.plugins) {
    const rel = `plugins/${p.name}/index.html`;
    if (!files.has(rel)) {
      throw new Error(`Missing generated plugin detail page: out/${rel}`);
    }
    const pageHtml = read(rel);
    const isCommercial = p.tier === "pro" || p.tier === "enterprise";
    if (!pageHtml.includes('class="summaryCard"')) {
      throw new Error(`out/${rel} is missing Operator Summary Card`);
    }
    if (!isCommercial) {
      const readmeIdx = pageHtml.indexOf('class="pluginReadme"');
      if (readmeIdx === -1) {
        throw new Error(`out/${rel} is missing rendered operator README container (.pluginReadme)`);
      }
      const readmeTail = pageHtml.slice(readmeIdx);
      if (!/<h2[\s>]/.test(readmeTail) || readmeTail.length < 400) {
        throw new Error(`out/${rel} appears to render a stub instead of full operator README HTML`);
      }
      if (p.bundled) {
        if (
          !pageHtml.includes('class="pluginApiBox"') ||
          !pageHtml.includes(`href="/api/#${p.name}"`)
        ) {
          throw new Error(`Bundled plugin page out/${rel} is missing direct /api/ links`);
        }
      }
    } else {
      if (!pageHtml.includes('class="commercialSpec"')) {
        throw new Error(`Commercial plugin page out/${rel} is missing structured integration spec`);
      }
      if (!pageHtml.includes('href="/plugins/commercial.json"')) {
        throw new Error(
          `Commercial plugin page out/${rel} must link to /plugins/commercial.json instead of registry.json`,
        );
      }
      if (!pageHtml.includes('href="/docs/explanation/security-and-isolation/"')) {
        throw new Error(
          `Commercial plugin page out/${rel} is missing /docs/explanation/security-and-isolation/ link`,
        );
      }
    }
  }

  // 3. `/pricing/` links to all 6 commercial plugin pages + security-and-isolation + consistent Pro cap
  if (!files.has("pricing/index.html")) {
    throw new Error("Missing generated pricing page: out/pricing/index.html");
  }
  const pricingHtml = read("pricing/index.html");
  for (const slug of EXPECTED_COMMERCIAL_SLUGS) {
    const expectedHref = `href="/plugins/${slug}/"`;
    if (!pricingHtml.includes(expectedHref)) {
      throw new Error(`out/pricing/index.html is missing link to ${expectedHref}`);
    }
  }
  if (!pricingHtml.includes('href="/docs/explanation/security-and-isolation/"')) {
    throw new Error(
      'out/pricing/index.html is missing link to "/docs/explanation/security-and-isolation/"',
    );
  }
  if (!pricingHtml.includes("under $10M annual revenue")) {
    throw new Error(
      'out/pricing/index.html is missing consistent "under $10M annual revenue" wording',
    );
  }
  if (!/100% self-hosted plugins/i.test(pricingHtml)) {
    throw new Error(
      "out/pricing/index.html must explicitly state Pro & Enterprise are 100% self-hosted plugins",
    );
  }

  // 4. Homepage names providers, Thermy, Plugins, and A/A + interleaved A/B + B/A judging
  const homeHtml = read("index.html");
  for (const provider of EXPECTED_HOME_PROVIDERS) {
    if (!homeHtml.includes(provider)) {
      throw new Error(`out/index.html is missing supported model provider "${provider}"`);
    }
  }
  if (!homeHtml.includes("Thermy") || !homeHtml.includes("/plugins/")) {
    throw new Error("out/index.html must explain Thermy and link to /plugins/");
  }
  if (!homeHtml.includes("A/A") || !homeHtml.includes("A/B + B/A")) {
    throw new Error(
      "out/index.html must highlight A/A noise calibration and interleaved A/B + B/A timing",
    );
  }

  // 5. `out/llms-full.txt` includes `## Plugins` covering all 26 plugins (20 OSS + 6 commercial)
  const llmsFull = read("llms-full.txt");
  if (!llmsFull.includes("\n## Plugins\n")) {
    throw new Error('out/llms-full.txt is missing the rendered "## Plugins" section');
  }
  for (const p of pluginsReg.plugins) {
    if (!llmsFull.includes(`### ${p.name} (`)) {
      throw new Error(`out/llms-full.txt "## Plugins" section is missing entry for "${p.name}"`);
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
  let pluginPagesScanned = 0;
  /** @param {string} name */
  const read = (name) => readFileSync(resolve(out, name), "utf8");

  for (const file of files) {
    if (!file.endsWith(".html")) continue;
    if (file === "plugins/index.html" || /^plugins\/[^/]+\/index\.html$/.test(file)) {
      pluginPagesScanned += 1;
    }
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
    "plugins/commercial.json",
    "examples/registry.json",
    "releases.json",
    "api/authentication-and-protocols/index.html",
    "api/authentication-and-protocols.md",
    "api/cli/index.html",
    "api/cli.md",
    "api/openapi.json",
    "api/catalog.json",
  ]) {
    if (!files.has(file) || !statSync(resolve(out, file)).size)
      throw new Error(`Missing or empty output: ${file}`);
  }

  // Enforce compact llms-small.txt budget (< 150 KiB) while keeping llms-full.txt complete.
  const llmsSmallBytes = statSync(resolve(out, "llms-small.txt")).size;
  if (llmsSmallBytes >= MAX_LLMS_SMALL_BYTES) {
    throw new Error(
      `out/llms-small.txt is too large: ${llmsSmallBytes} bytes (limit < ${MAX_LLMS_SMALL_BYTES} bytes / 150 KiB)`,
    );
  }

  // Verify every Core + Bundled Plugin action page and Markdown twin was emitted.
  for (const def of EXPECTED_API_ACTIONS) {
    const slug = def.name.replaceAll(".", "/").replaceAll("_", "-");
    for (const rel of [`api/${slug}/index.html`, `api/${slug}.md`]) {
      if (!files.has(rel)) {
        throw new Error(`Missing generated API action page: out/${rel}`);
      }
    }
  }

  validateRegistry(read, "examples/registry.json", TemplatesRegistryV1Schema);
  validateRegistry(read, "plugins/registry.json", PluginsRegistryV1Schema);
  validateRegistry(read, "releases.json", ReleasesRegistryV1Schema);
  validateApiJsonOutputs(read);
  validateTopNavAndAriaCurrent(read);
  validatePluginsPricingHomeAndLlms(read, files);

  const cliHtml = read("api/cli/index.html");
  for (const marker of [
    "thermite join",
    "thermite pair",
    "join.sh",
    "setup.sh",
    "thermite-runner",
    "thermite mint-local-token",
    "--device-plugin",
    "--tailscale-auth-key-file",
  ]) {
    if (!cliHtml.includes(marker)) {
      throw new Error(`out/api/cli/index.html is missing required CLI marker: ${marker}`);
    }
  }

  // Verify Discord links, Fathom analytics tag, and page-specific OG PNG social cards.
  const discordUrl = "https://discord.gg/3Qs2uejUf9";
  for (const page of ["index.html", "docs/index.html", "api/index.html"]) {
    if (!read(page).includes(discordUrl)) {
      throw new Error(`out/${page} is missing Discord link (${discordUrl})`);
    }
  }
  for (const page of [
    "index.html",
    "pricing/index.html",
    "docs/index.html",
    "api/index.html",
    "404.html",
  ]) {
    const htmlDoc = read(page);
    if (
      !htmlDoc.includes('src="https://cdn.usefathom.com/script.js"') ||
      !htmlDoc.includes('data-site="RNENIVAD"') ||
      !htmlDoc.includes('data-included-domains="usethermite.com"')
    ) {
      throw new Error(`out/${page} is missing required Fathom Analytics script tag (RNENIVAD)`);
    }
  }
  /** @type {Set<string>} */
  const seenOgImages = new Set();
  for (const htmlFile of html.keys()) {
    const htmlDoc = read(htmlFile);
    const expectedRel = ogImageRelPathForHtmlFile(htmlFile);
    const expectedUrl = `${SITE_ORIGIN}/${expectedRel}`;
    if (!htmlDoc.includes(`property="og:image" content="${expectedUrl}"`)) {
      throw new Error(
        `out/${htmlFile} is missing expected page-specific og:image (${expectedUrl})`,
      );
    }
    if (!htmlDoc.includes(`name="twitter:image" content="${expectedUrl}"`)) {
      throw new Error(
        `out/${htmlFile} is missing expected page-specific twitter:image (${expectedUrl})`,
      );
    }
    if (!files.has(expectedRel) || !statSync(resolve(out, expectedRel)).size) {
      throw new Error(
        `Missing or empty generated OG image for out/${htmlFile}: out/${expectedRel}`,
      );
    }
    seenOgImages.add(expectedRel);
  }
  if (seenOgImages.size !== html.size) {
    throw new Error(`Expected ${html.size} unique per-page OG images, found ${seenOgImages.size}`);
  }

  const expectedPluginPageCount =
    PluginsRegistryV1Schema.parse(readJson(read, "plugins/registry.json")).plugins.length + 1;
  if (pluginPagesScanned < expectedPluginPageCount) {
    throw new Error(
      `Expected local link scanner to inspect at least ${expectedPluginPageCount} /plugins/** HTML pages, found ${pluginPagesScanned}`,
    );
  }

  // Decision #3A check: light-only website strips dark <source> outside manage-plugins-and-themes.
  if (read("docs/index.html").includes("prefers-color-scheme: dark")) {
    throw new Error(
      'Decision #3A violated: out/docs/index.html still contains a "prefers-color-scheme: dark" <source>',
    );
  }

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
    `Verified ${html.size} HTML pages, ${EXPECTED_API_ACTIONS.length} API actions, llms-small.txt (${llmsSmallBytes} B), local links, srcset, Markdown, registries, API JSONs, _headers, search, exports and downloads.`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  checkWebsite();
}
