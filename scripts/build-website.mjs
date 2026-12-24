// @ts-check
// Build the public site from the exact same action definitions, CLI workflows, docs manifest,
// and registries as Control.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ERGONOMIC_CLI_COMMANDS } from "@thermite/cli";
import { buildApiCatalog, buildOpenApiSpec } from "@thermite/control";
import { API_RESOURCE_GROUPS, CORE_ACTIONS } from "@thermite/core/api";
import { DocsManifestSchema } from "@thermite/core/registries";
import { checkWebsite } from "./check-website.mjs";
import { HOST_WRAPPER_COMMANDS } from "./generate-api-docs.mjs";

/** @typedef {import("@thermite/control").CatalogActionEntry} CatalogActionEntry */
/** @typedef {import("@thermite/control").CoverageKey} CoverageKey */
/** @typedef {import("@thermite/core/registries").DocsManifestEntry} DocsManifestEntry */
/** @typedef {{ sourceRepoPath: string; websiteRouteByRepoPath: ReadonlyMap<string, string>; repoRef?: string }} RewriteCtx */

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, "..");

export const THERMITE_REPO_REF = process.env.THERMITE_REPO_REF?.trim() || "v1";
const GITHUB_REPO_URL = "https://github.com/iammrduncan/thermite";

/** @type {readonly [CoverageKey, string, string][]} */
const PROFILE_ROWS = [
  [
    "viewer",
    "Read-only token",
    "Inspect campaigns, runs, attempts, needs, machines, KB, settings, providers, and plugins.",
  ],
  [
    "operator",
    "Day-to-day operator",
    "Viewer capabilities plus starting/pausing runs, rejudging attempts, and managing compute.",
  ],
  [
    "autonomous_delegate",
    "Full campaign delegation",
    "End-to-end campaign operations (including promotions, needs, settings, terminal, and plugins) excluding `tokens:manage` and `plugins:manage`.",
  ],
  [
    "owner",
    "Full control (`*`)",
    "Unrestricted access including policy grant token lifecycle and plugin install/uninstall.",
  ],
  [
    "run_worker",
    "Internal agent (blocked)",
    "Structurally denied all Control Door actions regardless of grant; interacts only through sandboxed tools.",
  ],
  [
    "run_advisor",
    "Internal agent (blocked)",
    "Structurally denied all Control Door actions regardless of grant; emits advisory directives only.",
  ],
];

const HOST_BRIDGE_CMDS = new Set(["status", "up", "down", "logs", "update", "backup", "restore"]);
const PUBLISHED_ROOT_FILES = new Set([
  "setup.sh",
  "join.sh",
  "agent-setup.txt",
  "releases.json",
  "examples/registry.json",
  "plugins/registry.json",
]);
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/;
const EXTERNAL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/** @param {string} s */
const escCell = (s) => s.replaceAll("|", "\\|").replaceAll("\n", " ");
/** @param {string} cmd */
const resolveCliLayer = (cmd) =>
  cmd === "runner"
    ? "CLI / Daemon"
    : HOST_BRIDGE_CMDS.has(cmd)
      ? "CLI / Host"
      : "CLI (`packages/cli`)";
/** @param {CatalogActionEntry} a */
const actionSlug = (a) => a.name.replaceAll(".", "/").replaceAll("_", "-");

/**
 * Resolves the staged file path and Starlight URL for a website-surface manifest entry.
 * @param {Pick<DocsManifestEntry, "slug" | "websiteSlug" | "repoPath">} entry
 * @returns {{ fileRel: string; urlPath: string }}
 */
export function resolveWebsiteTarget(entry) {
  const raw = entry.websiteSlug ?? entry.slug;
  if (raw === "" || raw === "index" || entry.repoPath === "docs/index.md") {
    return { fileRel: "index.md", urlPath: "/docs/" };
  }
  const clean = raw.replace(/^\/+|\/+$/g, "");
  return { fileRel: `${clean}.md`, urlPath: `/docs/${clean}/` };
}

/** @param {string} rawUrl @param {RewriteCtx} ctx @returns {string} */
export function rewriteTargetUrl(rawUrl, ctx) {
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    EXTERNAL_SCHEME_RE.test(trimmed)
  ) {
    return rawUrl;
  }

  const hashIdx = trimmed.indexOf("#");
  const hashPart = hashIdx >= 0 ? trimmed.slice(hashIdx) : "";
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const queryIdx = beforeHash.indexOf("?");
  const queryPart = queryIdx >= 0 ? beforeHash.slice(queryIdx) : "";
  const pathPart = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
  if (!pathPart) return rawUrl;

  const trailingSlash = pathPart.endsWith("/");
  const sourceDir = posix.dirname(ctx.sourceRepoPath.replaceAll("\\", "/"));
  const resolved = posix.normalize(sourceDir === "." ? pathPart : posix.join(sourceDir, pathPart));
  if (resolved === ".." || resolved.startsWith("../")) return rawUrl;

  if (resolved.startsWith("docs/assets/screenshots/")) {
    return `/docs-assets/${resolved.slice("docs/assets/screenshots/".length)}${queryPart}${hashPart}`;
  }
  if (resolved === "docs/reference/api-mcp-cli.md") return `/api/${hashPart}`;

  const websiteRoute = ctx.websiteRouteByRepoPath.get(resolved);
  if (websiteRoute) return `${websiteRoute}${hashPart}`;
  if (resolved === "docs/index.md") return `/docs/${hashPart}`;
  if (resolved === "plugins/README.md" || resolved === "plugins/" || resolved === "plugins") {
    return `/plugins/${hashPart}`;
  }
  const pluginReadme = /^plugins\/([a-z0-9][a-z0-9-]*)\/README\.md$/.exec(resolved);
  if (pluginReadme) return `/plugins/${pluginReadme[1]}/${hashPart}`;
  if (PUBLISHED_ROOT_FILES.has(resolved)) return `/${resolved}${queryPart}${hashPart}`;

  const ref = ctx.repoRef?.trim() || THERMITE_REPO_REF;
  if (trailingSlash) {
    const cleanDir = resolved.replace(/\/+$/, "");
    return cleanDir === "." || !cleanDir
      ? `${GITHUB_REPO_URL}/tree/${ref}${hashPart}`
      : `${GITHUB_REPO_URL}/tree/${ref}/${cleanDir}${hashPart}`;
  }
  return `${GITHUB_REPO_URL}/blob/${ref}/${resolved}${queryPart}${hashPart}`;
}

/** @param {string} rawSrcset @param {RewriteCtx} ctx @returns {string} */
export function rewriteSrcsetAttribute(rawSrcset, ctx) {
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < rawSrcset.length; ) {
    while (i < rawSrcset.length && (rawSrcset[i] === "," || /\s/.test(rawSrcset[i] ?? ""))) i += 1;
    if (i >= rawSrcset.length) break;
    const urlStart = i;
    const isData = rawSrcset.slice(i, i + 5).toLowerCase() === "data:";
    while (
      i < rawSrcset.length &&
      !/\s/.test(rawSrcset[i] ?? "") &&
      (isData || rawSrcset[i] !== ",")
    ) {
      i += 1;
    }
    const urlToken = rawSrcset.slice(urlStart, i);
    const descStart = i;
    while (i < rawSrcset.length && rawSrcset[i] !== ",") i += 1;
    const descriptor = rawSrcset.slice(descStart, i).trim();
    if (rawSrcset[i] === ",") i += 1;
    const rewrittenUrl = rewriteTargetUrl(urlToken, ctx);
    out.push(descriptor ? `${rewrittenUrl} ${descriptor}` : rewrittenUrl);
  }
  return out.join(", ");
}

/** @param {string} text @param {RewriteCtx} ctx @returns {string} */
function rewriteProseSegment(text, ctx) {
  /** @param {string} rawTarget */
  const rewriteMdDest = (rawTarget) => {
    const wrapped = rawTarget.startsWith("<") && rawTarget.endsWith(">");
    const next = rewriteTargetUrl(wrapped ? rawTarget.slice(1, -1) : rawTarget, ctx);
    return wrapped || /\s/.test(next) ? `<${next}>` : next;
  };
  return text
    .replace(
      /(!\[[^\]]*\])\((<[^>]+>|[^\s)]+)(\s+(?:"[^"]*"|'[^']*'))?\)/g,
      (_m, label, dest, title = "") => `${label}(${rewriteMdDest(dest)}${title})`,
    )
    .replace(
      /(?<!!)(\[(?:[^[\]]|!\[[^\]]*\]\([^)]*\)|\[[^\]]*\])*\])\((<[^>]+>|[^\s)]+)(\s+(?:"[^"]*"|'[^']*'))?\)/g,
      (_m, label, dest, title = "") => `${label}(${rewriteMdDest(dest)}${title})`,
    )
    .replace(
      /^(\s*\[[^\]]+\]:\s*)(<[^>]+>|[^\s]+)(.*)$/gm,
      (_m, prefix, dest, rest) => `${prefix}${rewriteMdDest(dest)}${rest}`,
    )
    .replace(/(?<![-\w])(srcset\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi, (_m, prefix, dbl, sgl) => {
      const q = dbl !== undefined ? '"' : "'";
      return `${prefix}${q}${rewriteSrcsetAttribute(dbl ?? sgl ?? "", ctx)}${q}`;
    })
    .replace(/(?<![-\w])((?:src|href)\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi, (_m, prefix, dbl, sgl) => {
      const q = dbl !== undefined ? '"' : "'";
      return `${prefix}${q}${rewriteTargetUrl(dbl ?? sgl ?? "", ctx)}${q}`;
    });
}

/** @param {string} chunk @param {RewriteCtx} ctx @returns {string} */
function rewriteOutsideInlineCode(chunk, ctx) {
  /** @type {string[]} */
  const spans = [];
  let masked = "";
  for (let cursor = 0; cursor < chunk.length; ) {
    const tickStart = chunk.indexOf("`", cursor);
    if (tickStart === -1) {
      masked += chunk.slice(cursor);
      break;
    }
    if (tickStart > cursor) masked += chunk.slice(cursor, tickStart);
    let tickEnd = tickStart;
    while (tickEnd < chunk.length && chunk[tickEnd] === "`") tickEnd += 1;
    const fence = chunk.slice(tickStart, tickEnd);
    const closeIdx = chunk.indexOf(fence, tickEnd);
    if (closeIdx === -1) {
      masked += chunk.slice(tickStart);
      break;
    }
    cursor = closeIdx + fence.length;
    const idx = spans.length;
    spans.push(chunk.slice(tickStart, cursor));
    masked += `\uE000THERMITE_CODE_${idx}\uE001`;
  }
  const rewritten = rewriteProseSegment(masked, ctx);
  if (spans.length === 0) return rewritten;
  return rewritten.replace(/\uE000THERMITE_CODE_(\d+)\uE001/g, (_m, rawIdx) => {
    const idx = Number(rawIdx);
    return spans[idx] ?? "";
  });
}

/**
 * Rewrites relative `.md` links and screenshot asset paths in staged canonical Markdown
 * while preserving fenced code blocks and inline code spans.
 * @param {string} markdown
 * @param {RewriteCtx} ctx
 * @returns {string}
 */
export function rewriteStagedMarkdown(markdown, ctx) {
  /** @type {string[]} */
  const result = [];
  /** @type {string[]} */
  let proseBuf = [];
  /** @type {{ char: string; len: number } | null} */
  let openFence = null;
  const flush = () => {
    if (proseBuf.length > 0) {
      result.push(rewriteOutsideInlineCode(proseBuf.join("\n"), ctx));
      proseBuf = [];
    }
  };
  for (const line of markdown.split("\n")) {
    const trimmed = line.trimStart();
    if (!openFence) {
      const m = /^(`{3,}|~{3,})/.exec(trimmed);
      if (m) {
        flush();
        const marker = m[1] ?? "```";
        openFence = { char: marker[0] ?? "`", len: marker.length };
        result.push(line.replace(/\s+thermite-validate\b/gi, ""));
      } else {
        proseBuf.push(line);
      }
    } else {
      result.push(line);
      if (new RegExp(`^${openFence.char}{${openFence.len},}\\s*$`).test(trimmed)) openFence = null;
    }
  }
  flush();
  return result.join("\n");
}

/** @param {string} rawContent @param {DocsManifestEntry} entry @param {RewriteCtx} ctx */
function prepareStagedDoc(rawContent, entry, ctx) {
  const match = FRONTMATTER_RE.exec(rawContent);
  if (match) {
    let fm = match[1] ?? "";
    const body = rawContent.slice(match[0].length);
    if (!/^title\s*:/m.test(fm)) fm = `title: ${JSON.stringify(entry.title)}\n${fm}`;
    if (entry.description && !/^description\s*:/m.test(fm)) {
      fm = `${fm}\ndescription: ${JSON.stringify(entry.description)}`;
    }
    return `---\n${fm}\n---\n${rewriteStagedMarkdown(body, ctx)}`;
  }
  const fmLines = [`title: ${JSON.stringify(entry.title)}`];
  if (entry.description) fmLines.push(`description: ${JSON.stringify(entry.description)}`);
  return `---\n${fmLines.join("\n")}\n---\n\n${rewriteStagedMarkdown(rawContent, ctx)}`;
}

/**
 * Stages `docs/manifest.json` entries with `surfaces.includes("website")` into
 * `packages/website/src/content/docs/docs/` (no-op when zero website entries exist).
 * @param {string} repoDir
 * @param {{ docsOutDir?: string; repoRef?: string }} [opts]
 */
export function stageCanonicalDocs(repoDir, opts = {}) {
  const manifestPath = resolve(repoDir, "docs/manifest.json");
  if (!existsSync(manifestPath)) return { staged: 0 };

  const manifest = DocsManifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
  const websiteEntries = manifest.entries.filter((e) => e.surfaces.includes("website"));
  if (websiteEntries.length === 0) return { staged: 0 };

  const docsOutDir = resolve(
    opts.docsOutDir ?? resolve(repoDir, "packages/website/src/content/docs/docs"),
  );
  const repoRef = opts.repoRef ?? THERMITE_REPO_REF;
  const websiteRouteByRepoPath = new Map(
    websiteEntries.map((entry) => [entry.repoPath, resolveWebsiteTarget(entry).urlPath]),
  );

  rmSync(docsOutDir, { force: true, recursive: true });
  for (const entry of websiteEntries) {
    const sourcePath = resolve(repoDir, entry.repoPath);
    if (!existsSync(sourcePath)) {
      throw new Error(`Missing canonical website doc in docs/manifest.json: ${entry.repoPath}`);
    }
    const target = resolveWebsiteTarget(entry);
    const destFile = resolve(docsOutDir, target.fileRel);
    mkdirSync(dirname(destFile), { recursive: true });
    writeFileSync(
      destFile,
      prepareStagedDoc(readFileSync(sourcePath, "utf8"), entry, {
        sourceRepoPath: entry.repoPath,
        websiteRouteByRepoPath,
        repoRef,
      }),
    );
  }
  return { staged: websiteEntries.length };
}

/** Copies `docs/assets/screenshots/*.webp` into `out/docs-assets/` when present. @param {string} repoDir @param {string} outDir */
export function copyDocsAssets(repoDir, outDir) {
  const srcDir = resolve(repoDir, "docs/assets/screenshots");
  if (!existsSync(srcDir) || !statSync(srcDir).isDirectory()) return 0;
  let copied = 0;
  for (const entry of readdirSync(srcDir, { recursive: true }).sort()) {
    const rel = String(entry).replaceAll("\\", "/");
    const absSrc = resolve(srcDir, rel);
    if (!rel.endsWith(".webp") || !statSync(absSrc).isFile()) continue;
    const absDest = resolve(outDir, "docs-assets", rel);
    mkdirSync(dirname(absDest), { recursive: true });
    copyFileSync(absSrc, absDest);
    copied += 1;
  }
  return copied;
}

/** @param {string} apiDir @param {ReturnType<typeof buildApiCatalog>} catalog */
function generateApiPages(apiDir, catalog) {
  /**
   * @param {string} relPath
   * @param {string} title
   * @param {string[]} lines
   * @param {{ description?: string; sidebar?: { label?: string; order?: number } }} [meta]
   */
  const page = (relPath, title, lines, meta = {}) => {
    const file = resolve(apiDir, `${relPath}.md`);
    mkdirSync(dirname(file), { recursive: true });
    const fm = [`title: ${JSON.stringify(title)}`];
    if (meta.description) fm.push(`description: ${JSON.stringify(meta.description)}`);
    if (meta.sidebar) {
      fm.push("sidebar:");
      if (meta.sidebar.label) fm.push(`  label: ${JSON.stringify(meta.sidebar.label)}`);
      if (meta.sidebar.order !== undefined) fm.push(`  order: ${meta.sidebar.order}`);
    }
    writeFileSync(file, [`---\n${fm.join("\n")}\n---`, ...lines, ""].join("\n\n"));
  };
  /** @param {string} label @param {unknown} value */
  const schema = (label, value) =>
    `## ${label}\n\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;

  // Only this ignored collection is generated. Delete stale action pages after a rename.
  rmSync(apiDir, { force: true, recursive: true });

  const { summary } = catalog;
  const overview = [
    "Use the same actions through REST, MCP and the CLI. Your token needs the listed capability and access to the target resource. Control exposes its live catalog, including enabled plugins, at `/v1/catalog.json` and its OpenAPI document at `/v1/openapi.json`.",
    "Open `/docs` on your own Control to try requests. Start with a read such as `thermite campaigns list`. Check the target and your permissions before submitting a change.",
    [
      "- [CLI & Host Commands](/api/cli/) — ergonomic CLI workflows and host lifecycle commands",
      "- [OpenAPI 3.1 JSON](/api/openapi.json) — static Core OpenAPI specification",
      "- [API Catalog JSON](/api/catalog.json) — static Core action catalog and policy coverage",
    ].join("\n"),
    "## Policy profiles",
    "Every Core action checks a single capability through `@thermite/core/policy` (`evaluatePolicy`). Internal run agents (`run_worker` and `run_advisor`) are structurally blocked from the Control Door regardless of grant.",
    [
      "| Profile / Principal | Kind | Allowed Core Actions | Coverage | Summary |",
      "| --- | --- | --- | --- | --- |",
      ...PROFILE_ROWS.map(([key, scope, notes]) => {
        const count = summary.byProfile[key] ?? 0;
        const pct =
          summary.totalActions === 0 ? 0 : Math.round((count / summary.totalActions) * 100);
        return `| \`${key}\` | ${scope} | **${count} / ${summary.totalActions}** | ${pct}% | ${escCell(notes)} |`;
      }),
    ].join("\n"),
  ];

  /** @type {Map<string, CatalogActionEntry[]>} */
  const grouped = new Map();
  for (const a of catalog.actions) {
    const bucket = grouped.get(a.group) ?? [];
    bucket.push(a);
    grouped.set(a.group, bucket);
  }
  /** @type {string[]} */
  const canonicalOrder = API_RESOURCE_GROUPS.map((g) => g.id);
  const canonicalSet = new Set(canonicalOrder);
  const orderedGroups = [
    ...canonicalOrder.filter((id) => grouped.has(id)),
    ...[...grouped.keys()].filter((id) => !canonicalSet.has(id)).sort(),
  ];

  for (const group of orderedGroups) {
    const actions = grouped.get(group) ?? [];
    overview.push(
      `## ${group}`,
      actions.map((a) => `- [${a.name}](/api/${actionSlug(a)}/) — ${a.summary}`).join("\n"),
    );
    for (const a of actions) {
      page(actionSlug(a), a.name, [
        a.summary,
        `- REST · \`${a.http.method} ${a.http.path}\`\n- Permission · \`${a.capability}\`\n- CLI · \`${a.cli.command}\`\n- MCP · ${a.mcp.exposed ? `\`${a.mcp.tool}\`` : "Unavailable"}\n- Idempotent · ${a.idempotent ? "Yes" : "No"}`,
        schema("Input", a.inputSchema),
        schema("Output", a.outputSchema),
      ]);
    }
  }

  overview.push(
    "## Special endpoints",
    catalog.specialEndpoints
      .map((e) => `- \`${e.method} ${e.path}\` · ${e.summary} (auth: \`${e.auth}\`)`)
      .join("\n"),
  );
  page("index", "REST, MCP and CLI", overview, {
    description: "Core REST, MCP, and CLI actions, PolicyGrant profiles, and special endpoints.",
    sidebar: { label: "Overview", order: 0 },
  });

  page(
    "cli",
    "CLI & Host Commands",
    [
      `In addition to auto-generated commands for all ${summary.totalActions} Core actions in the [REST, MCP and CLI reference](/api/), the \`thermite\` CLI (\`packages/cli\`) and the host lifecycle wrapper (\`deploy/thermite\`, installed by [setup.sh](/setup.sh)) ship first-class workflows for campaign authoring, runner enrollment, and day-2 operations. Pass \`--json\` to CLI commands for machine-readable output.`,
      "## Ergonomic CLI commands",
      [
        "| Command | Usage | Layer | Purpose |",
        "| --- | --- | --- | --- |",
        ...ERGONOMIC_CLI_COMMANDS.map(
          (row) =>
            `| **\`thermite ${row.command}\`** | \`${escCell(row.usage)}\` | ${resolveCliLayer(row.command)} | ${escCell(row.summary)} |`,
        ),
      ].join("\n"),
      "## Host wrapper commands",
      "Installed to `/usr/local/bin/thermite` on systemd Linux hosts by `/setup.sh`.",
      [
        "| Command | Usage | Layer | Purpose |",
        "| --- | --- | --- | --- |",
        ...HOST_WRAPPER_COMMANDS.map(
          (row) =>
            `| **\`thermite ${row.command}\`** | \`${escCell(row.usage)}\` | ${row.layer} | ${escCell(row.summary)} |`,
        ),
      ].join("\n"),
      "## Dynamic plugin commands",
      "Run `thermite plugin <group> <action>` to invoke enabled plugin actions discovered live from Control's `/v1/catalog.json` (static Core snapshot at [API Catalog JSON](/api/catalog.json)).",
    ],
    {
      description: "First-class ergonomic CLI workflows and host lifecycle wrapper commands.",
      sidebar: { label: "CLI & Host Commands", order: 1 },
    },
  );
}

/** @param {{ repoDir?: string; outDir?: string }} [opts] */
export function buildWebsite(opts = {}) {
  const repo = resolve(opts.repoDir ?? DEFAULT_REPO_ROOT);
  const apiDir = resolve(repo, "packages/website/src/content/docs/api");
  const outDir = resolve(opts.outDir ?? resolve(repo, "out"));

  stageCanonicalDocs(repo, { repoRef: THERMITE_REPO_REF });

  const catalog = buildApiCatalog(CORE_ACTIONS);
  const openApiSpec = buildOpenApiSpec(CORE_ACTIONS);
  generateApiPages(apiDir, catalog);

  execFileSync("npm", ["run", "build", "--workspace", "@thermite/website"], {
    cwd: repo,
    stdio: "inherit",
    env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1", THERMITE_REPO_REF },
  });

  /** @param {string} destRel @param {string} [sourceRel] */
  const publish = (destRel, sourceRel = destRel) => {
    const dest = resolve(outDir, destRel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(resolve(repo, sourceRel), dest);
  };

  for (const name of PUBLISHED_ROOT_FILES) publish(name);

  mkdirSync(resolve(outDir, "api"), { recursive: true });
  writeFileSync(resolve(outDir, "api/openapi.json"), `${JSON.stringify(openApiSpec, null, 2)}\n`);
  writeFileSync(resolve(outDir, "api/catalog.json"), `${JSON.stringify(catalog, null, 2)}\n`);

  copyDocsAssets(repo, outDir);

  /** @param {string} relPath */
  const readRegistry = (relPath) => {
    const data = JSON.parse(readFileSync(resolve(outDir, relPath), "utf8"));
    if (data.schemaVersion !== 1) throw new Error(`Unsupported registry version in ${relPath}`);
    return data;
  };
  readRegistry("plugins/registry.json");
  readRegistry("releases.json");
  for (const item of readRegistry("examples/registry.json").templates) {
    const url = new URL(item.yamlUrl);
    if (
      url.origin !== "https://usethermite.com" ||
      !/^\/examples\/[a-z0-9_/-]+\/thermite\.yaml$/.test(url.pathname)
    ) {
      throw new Error(`Unexpected template URL: ${url}`);
    }
    const path = url.pathname.slice(1);
    publish(path);
    if (
      createHash("sha256")
        .update(readFileSync(resolve(outDir, path)))
        .digest("hex") !== item.sha256
    ) {
      throw new Error(`Stale checksum: ${path}`);
    }
  }

  // Preserve deep links from the frozen v0.2.4 archive route manifest.
  const redirects = resolve(outDir, "_redirects");
  /** @type {Map<string, string>} */
  const destinations = new Map();
  for (const line of readFileSync(redirects, "utf8").trim().split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const [from, to] = line.split(/\s+/, 2);
    if (from && to) destinations.set(from, to);
  }
  /** @type {{ archiveBaseUrl: string; files: string[] }} */
  const legacyManifest = JSON.parse(
    readFileSync(resolve(repo, "packages/website/src/v0-legacy-routes.json"), "utf8"),
  );
  const archiveBase = legacyManifest.archiveBaseUrl.replace(/\/+$/, "");
  /** @type {string[]} */
  const archive = [];
  for (const file of legacyManifest.files) {
    const normalized = file.replaceAll("\\", "/");
    const slug = normalized.replace(/(\/index)?\.mdx?$/, "");
    const route = `/${slug}/`;
    const original = `${archiveBase}/${normalized}`;
    const target = destinations.get(route);
    if (!target && !route.startsWith("/studies/")) archive.push(`${route} ${original} 302`);
    const md =
      target?.startsWith("/docs/") || target === "/api/" ? `${target.slice(0, -1)}.md` : original;
    archive.push(`/${slug}.md ${md} 302`);
  }
  appendFileSync(redirects, `${archive.join("\n")}\n`);

  checkWebsite({ repoDir: repo, outDir });
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  buildWebsite();
}
