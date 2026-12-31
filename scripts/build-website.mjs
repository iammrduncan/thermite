// @ts-check
// Build the public site from the exact same action definitions, bundled Control plugin specs,
// CLI workflows, docs manifest, and registries as Control.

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
import { ERGONOMIC_CLI_COMMANDS, ERGONOMIC_COMMANDS } from "@thermite/cli";
import { buildApiCatalog, buildOpenApiSpec, EXAMPLES } from "@thermite/control";
import {
  API_RESOURCE_GROUPS,
  actionInputJsonSchema,
  actionOutputJsonSchema,
  CORE_ACTIONS,
  extractPathParams,
  sanitizeJsonSchema,
} from "@thermite/core/api";
import { ERROR_HTTP_STATUS } from "@thermite/core/errors";
import { DocsManifestSchema } from "@thermite/core/registries";
import GithubSlugger from "github-slugger";
import { defaultSchema, sanitize } from "hast-util-sanitize";
import { toHtml } from "hast-util-to-html";
import { toString as hastToString } from "hast-util-to-string";
import rehypeRaw from "rehype-raw";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { BUNDLED_PLUGIN_ACTION_SPECS } from "../packages/control/src/plugins/bundled-action-specs.ts";
import { checkWebsite } from "./check-website.mjs";
import {
  HOST_WRAPPER_COMMANDS,
  JOIN_FLAG_DESCRIPTIONS,
  JOIN_SH_OPTIONS,
  resolveCliLayer,
  SETUP_SH_OPTIONS,
  THERMITE_RUNNER_OPTIONS,
} from "./generate-api-docs.mjs";
import { generateWebsiteOgImages } from "./generate-og-images.mjs";

/** @typedef {import("@thermite/core/api").ActionDef} ActionDef */
/** @typedef {import("@thermite/core/api").JsonSchema} JsonSchema */
/** @typedef {import("@thermite/core/errors").ThermiteErrorCode} ThermiteErrorCode */
/** @typedef {import("@thermite/control").CatalogActionEntry} CatalogActionEntry */
/** @typedef {import("@thermite/control").CoverageKey} CoverageKey */
/** @typedef {import("@thermite/control").SpecialEndpointEntry} SpecialEndpointEntry */
/** @typedef {import("@thermite/core/registries").DocsManifestEntry} DocsManifestEntry */
/** @typedef {{ sourceRepoPath: string; websiteRouteByRepoPath: ReadonlyMap<string, string>; repoRef?: string; stripDarkSources?: boolean }} RewriteCtx */
/** @typedef {{ path: string; type: string; required: boolean; constraints: string; description: string }} SchemaFieldRow */
/** @typedef {{ area: string; details: string }} CommercialCapabilitySpec */
/** @typedef {{ schemaName: string; deployment: string; capabilities: CommercialCapabilitySpec[]; configLabel: string; configSnippet: string; securityNotes: string[] }} CommercialPluginSpec */
/** @typedef {{ name: string; method: string; path: string; summary: string; url: string }} StagedPluginApiAction */
/** @typedef {{ slug: string; readmeRepoPath: string | null; readmeHtml: string; readmeMarkdown: string; apiActions: StagedPluginApiAction[]; commercialSpec: CommercialPluginSpec | null }} StagedPluginEntry */
/** @typedef {{ schemaVersion: 1; plugins: Record<string, StagedPluginEntry> }} StagedPluginsPayload */
/** @typedef {{ type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HastNode[] }} HastNode */

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, "..");

export const THERMITE_REPO_REF = process.env.THERMITE_REPO_REF?.trim() || "main";
const GITHUB_REPO_URL = "https://github.com/iammrduncan/thermite";

/** All default-on actions documented on the public Website API surface (Core + Bundled). */
export const ALL_WEBSITE_API_ACTIONS = /** @type {readonly ActionDef[]} */ ([
  ...CORE_ACTIONS,
  ...BUNDLED_PLUGIN_ACTION_SPECS,
]);

/** @type {ReadonlyMap<string, string>} */
const BUNDLED_PLUGIN_BY_ACTION = new Map(
  BUNDLED_PLUGIN_ACTION_SPECS.map((spec) => [spec.name, spec.pluginId]),
);

/** @type {ReadonlyMap<string, ActionDef>} */
const ACTION_DEF_BY_NAME = new Map(ALL_WEBSITE_API_ACTIONS.map((def) => [def.name, def]));

/** @type {readonly { id: string; label: string }[]} */
export const BUNDLED_PLUGIN_GROUPS = [
  { id: "thermy", label: "Thermy Assistant" },
  { id: "notebooks", label: "Notebooks" },
  { id: "nats", label: "NATS Bus" },
  { id: "web", label: "Web Research" },
  { id: "dashboards", label: "Dashboards" },
  { id: "git-sync", label: "Git Sync" },
];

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

/** @type {readonly [CoverageKey, string][]} */
const ALLOWED_PROFILE_ORDER = [
  ["viewer", "viewer"],
  ["operator", "operator"],
  ["autonomous_delegate", "autonomous_delegate"],
  ["owner", "owner"],
];

/** @type {Readonly<Record<ThermiteErrorCode, { title: string; when: string }>>} */
const ERROR_CODE_DOCS = {
  VALIDATION_ERROR: {
    title: "Bad Request",
    when: "Request path, query, or JSON body failed Zod schema validation or payload size limits.",
  },
  UNAUTHORIZED: {
    title: "Unauthorized",
    when: "Missing, malformed, expired, or revoked `Authorization: Bearer` token or `thermite_session` cookie.",
  },
  FORBIDDEN: {
    title: "Forbidden",
    when: "Caller lacks the required capability or resource scope, hit an owner-session-only credential route with a Bearer token, or called from a blocked `run_worker` / `run_advisor` principal.",
  },
  NOT_FOUND: {
    title: "Not Found",
    when: "Target resource ID does not exist or is not visible within the caller's `PolicyGrant` scope.",
  },
  CONFLICT: {
    title: "Conflict",
    when: "State transition or optimistic concurrency check failed (for example, duplicate slug, stale revision, or invalid run lifecycle state).",
  },
  RATE_LIMITED: {
    title: "Too Many Requests",
    when: "Caller exceeded Control's request or sign-in rate limit; back off and retry.",
  },
  INTERNAL: {
    title: "Internal Server Error",
    when: "Unexpected server failure inside Control or PostgreSQL persistence.",
  },
  SERVICE_UNAVAILABLE: {
    title: "Service Unavailable",
    when: "Required subsystem or downstream dependency (such as NATS, runner, or provider) is temporarily unavailable.",
  },
};

/** @type {Readonly<Record<number, string>>} */
const HTTP_STATUS_TEXT = {
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No Content",
};

const PUBLISHED_ROOT_FILES = new Set([
  "setup.sh",
  "join.sh",
  "agent-setup.txt",
  "releases.json",
  "examples/registry.json",
  "plugins/registry.json",
  "plugins/commercial.json",
]);
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/;
const EXTERNAL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const DARK_SOURCE_TAG_RE =
  /[ \t]*<source\b[^>]*\bmedia\s*=\s*(?:"[^"]*prefers-color-scheme\s*:\s*dark[^"]*"|'[^']*prefers-color-scheme\s*:\s*dark[^']*')[^>]*\/?>[ \t]*\r?\n?/gi;
const DARK_SCREENSHOT_KEEP_REPO_PATH = "docs/how-to/manage-plugins-and-themes.md";

/**
 * Domain-realistic example inputs supplementing `EXAMPLES` from `packages/control/src/door/portal.ts`.
 * Every entry is validated against its Zod input schema in `api-website-renderer.test.ts`.
 * @type {Readonly<Record<string, Record<string, unknown>>>}
 */
const EXTRA_ACTION_EXAMPLES = {
  "campaigns.inspect_repo": {
    repoUrl: "https://github.com/org/matmul-cpu.git",
    ref: "main",
    paths: ["README.md", "Makefile"],
  },
  "events.list": { runId: "run_demo", limit: 50 },
  "runs.list": { campaignId: "cmp_demo", limit: 20 },
  "runs.pause": { runId: "run_demo", reason: "Inspecting latest candidate" },
  "runs.resume": { runId: "run_demo", reason: "Verified baseline stability" },
  "runs.close": { runId: "run_demo", reason: "Target latency reached" },
  "runs.set_frontier": {
    runId: "run_demo",
    attemptId: "att_demo",
    reason: "Branch from best verified attempt",
  },
  "runs.trigger_teacher": {
    runId: "run_demo",
    topic: "Review cache-blocking regressions on 1024x1024",
  },
  "ideas.list": { runId: "run_demo", status: "queued" },
  "ideas.enqueue": {
    runId: "run_demo",
    title: "Tile inner matmul loop for L1 cache",
    body: "Use 64x64 blocking with AVX2 micro-kernel while keeping numerical error <= 1e-6.",
    priority: "high",
  },
  "ideas.update": {
    runId: "run_demo",
    ideaId: "idea_demo",
    priority: "urgent",
  },
  "ideas.dismiss": {
    runId: "run_demo",
    ideaId: "idea_demo",
    reason: "Superseded by SIMD blocking candidate",
  },
  "attempts.list": { runId: "run_demo", limit: 25 },
  "attempts.diff": { runId: "run_demo", attemptId: "att_demo", compareTo: "parent" },
  "promotions.approve": {
    runId: "run_demo",
    attemptId: "att_demo",
    note: "Verified speed gain and accuracy guards",
  },
  "needs.list": { runId: "run_demo", status: "open" },
  "machines.list": { status: "online" },
  "machines.set_artifact_storage": {
    machineId: "m_demo",
    artifactStorage: "container_volume",
  },
  "machines.drain": { machineId: "m_demo", reason: "Driver maintenance window" },
  "machines.undrain": { machineId: "m_demo", reason: "Maintenance complete" },
  "machines.retire": { machineId: "m_demo", reason: "Decommissioning workstation" },
  "kb.collections_list": { kind: "shared" },
  "kb.collection_update": {
    collectionId: "kbc_demo",
    description: "Shared optimization findings across CPU campaigns",
  },
  "kb.tree": { collectionId: "kbc_demo", depth: 2 },
  "kb.item_update": {
    itemId: "1",
    title: "SIMD loop unrolling notes",
    tags: ["cpu", "simd"],
  },
  "kb.item_upload": {
    collectionId: "kbc_demo",
    filename: "benchmark-notes.md",
    mime: "text/markdown",
    contentBase64: "IyBCZW5jaG1hcmsgTm90ZXMK",
  },
  "settings.get": { section: "theme" },
  "providers.models": { providerId: "prv_demo", refresh: false },
  "tokens.list": { includeRevoked: false },
  "plugins.list": { refresh: false },
  "templates.list": { mode: "hill_climb" },
  // Bundled plugin: thermy
  "thermy.sessions_list": { limit: 20, scopeKind: "campaign" },
  "thermy.session_get": { sessionId: "sess_demo" },
  "thermy.send": {
    text: "Summarize the latest promoted attempt on run_demo",
    scopeKind: "campaign",
    scopeId: "cmp_demo",
  },
  "thermy.stop": { sessionId: "sess_demo" },
  "thermy.new_session": {
    title: "Matmul CPU triage",
    scopeKind: "campaign",
    scopeId: "cmp_demo",
  },
  "thermy.permissions_resolve": {
    askId: "ask_demo",
    answer: "once",
    note: "Approved single rejudge request",
  },
  "thermy.permissions_set_mode": { mode: "ask" },
  "thermy.permissions_rule_delete": { ruleId: "rule_demo" },
  "thermy.config_update": { effort: "medium", idleCompactMinutes: 30 },
  "thermy.inbox_list": { filter: "inbox", limit: 25 },
  "thermy.inbox_update": { ids: ["inb_demo"], unread: false, starred: true },
  "thermy.inbox_reply": {
    itemId: "inb_demo",
    text: "Hold promotion until we re-measure on a second runner.",
  },
  "thermy.memories_list": { query: "matmul", limit: 20 },
  "thermy.memories_add": {
    text: "Always pin GPU benchmark lanes to exclusive devices on H100 nodes.",
  },
  "thermy.memories_delete": { memoryId: "mem_demo" },
  "thermy.library_list": { limit: 20 },
  "thermy.library_delete": { itemId: "lib_demo" },
  "thermy.bot_plugins_set_enabled": { pluginId: "web-search", enabled: true },
  // Bundled plugin: notebooks
  "notebooks.list": { scope: "workspace" },
  "notebooks.get": { notebookId: "nb-demo" },
  "notebooks.create": {
    title: "Champion Latency Analysis",
    template: "champion_inspect",
    scope: "workspace",
  },
  "notebooks.save": {
    notebookId: "nb-demo",
    expectedRevision: 1,
    title: "Champion Latency Analysis (v2)",
  },
  "notebooks.delete": { notebookId: "nb-demo" },
  "notebooks.import": {
    title: "Imported Profiling Notebook",
    scope: "workspace",
    ipynb: { nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [] },
  },
  "notebooks.sessions_list": { activeOnly: true },
  "notebooks.kernel_start": {
    notebookId: "nb-demo",
    machineId: "m_demo",
    cpuCores: 2,
    memoryMb: 2048,
    networkMode: "offline",
  },
  "notebooks.kernel_stop": { sessionId: "nbs_demo", reason: "Analysis finished" },
  "notebooks.kernel_restart": { sessionId: "nbs_demo" },
  "notebooks.kernel_interrupt": { sessionId: "nbs_demo" },
  "notebooks.cell_execute": {
    sessionId: "nbs_demo",
    code: "import platform\nprint(platform.python_version())",
    timeoutMs: 30_000,
  },
  "notebooks.files_list": { sessionId: "nbs_demo", path: ".", maxDepth: 2 },
  "notebooks.reset_workspace": { notebookId: "nb-demo", machineId: "m_demo" },
  "notebooks.snapshot_kb": {
    notebookId: "nb-demo",
    collectionId: "kbc_demo",
    title: "Profiling summary snapshot",
  },
  // Bundled plugin: nats
  "nats.overview": { sampleMs: 250 },
  "nats.streams": { stream: "EVENTS", includeSubjects: true, maxSubjects: 20 },
  "nats.connections": { limit: 50, sort: "in_msgs" },
  "nats.subscriptions": { prefix: "t.machine.", limit: 100 },
  "nats.get_stream_config": { stream: "EVENTS" },
  "nats.update_stream_config": {
    stream: "EVENTS",
    patch: { maxAgeSec: 604_800 },
    dryRun: true,
    reason: "Preview 7-day EVENTS retention",
  },
  "nats.reset_stream_config": {
    stream: "EVENTS",
    dryRun: true,
    reason: "Preview reset to Thermite defaults",
  },
  // Bundled plugin: web
  "web.search": { query: "SIMD matrix multiplication cache blocking", count: 5 },
  "web.fetch": {
    url: "https://docs.python.org/3/library/timeit.html",
    format: "markdown",
    onlyMainContent: true,
  },
  "web.research": {
    question: "What are the trade-offs of INT4 vs FP8 KV-cache quantization?",
    maxSources: 4,
    mode: "auto",
  },
  // Bundled plugin: dashboards
  "dashboards.list": { scope: "workspace", includeBuiltin: true },
  "dashboards.save": {
    name: "Run Errors Overview",
    description: "Live table of error and warning telemetry across runs.",
    scope: "workspace",
    widgets: [
      {
        id: "recent-errors",
        title: "Recent errors & warnings",
        type: "table",
        tableMode: "query",
        colSpan: 12,
        explorerQuery: "level:error,warn",
        rowLimit: 20,
      },
    ],
  },
  "dashboards.delete": { dashboardId: "dash-demo" },
  // Bundled plugin: git-sync
  "git-sync.sync_now": { runId: "run_demo" },
  "git-sync.pull_bundle": { runId: "run_demo", outputPath: "run_demo-champion.bundle" },
  "git-sync.push_to_remote": {
    runId: "run_demo",
    targetRemoteUrl: "https://github.com/org/matmul-cpu.git",
    branch: "thermite/champion",
  },
};

/** @type {Readonly<Record<string, string>>} */
const FIELD_STRING_HINTS = {
  campaignId: "cmp_demo",
  runId: "run_demo",
  attemptId: "att_demo",
  needId: "need_demo",
  machineId: "m_demo",
  providerId: "prv_demo",
  collectionId: "kbc_demo",
  granteeCollection: "kbc_demo",
  targetCollection: "kbc_shared",
  itemId: "1",
  grantId: "gr_demo",
  entryId: "ev:1",
  requestId: "req_demo",
  viewId: "view_demo",
  credentialId: "gcr_demo",
  pluginName: "git-sync",
  pluginId: "web-search",
  templateId: "matmul-cpu",
  notebookId: "nb-demo",
  sessionId: "sess_demo",
  dashboardId: "dash-demo",
  askId: "ask_demo",
  ruleId: "rule_demo",
  memoryId: "mem_demo",
  ideaId: "idea_demo",
  messageId: "msg_demo",
  movedFromSessionId: "sess_prev",
  laneId: "lane-1",
  name: "demo",
  title: "Demo title",
  summary: "Demo summary",
  status: "ok",
  message: "Completed",
  reason: "Operator request",
  note: "Verified",
  url: "https://example.com/article",
  finalUrl: "https://example.com/article",
  repoUrl: "https://github.com/org/repo.git",
  targetRemoteUrl: "https://github.com/org/repo.git",
  createdAt: "2026-12-25T12:00:00Z",
  updatedAt: "2026-12-25T12:00:00Z",
  collectedAt: "2026-12-25T12:00:00Z",
  generatedAt: "2026-12-25T12:00:00Z",
  startedAt: "2026-12-25T12:00:00Z",
  lastActivityAt: "2026-12-25T12:00:00Z",
  commit: "a1b2c3d4e5f6",
  sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  version: "1.0.0-alpha.5",
};

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
/** @param {string} s */
const escCell = (s) => s.replaceAll("|", "\\|").replaceAll("\r", "").replaceAll("\n", " ").trim();
/** @param {{ name: string }} a */
export const actionSlug = (a) => a.name.replaceAll(".", "/").replaceAll("_", "-");
/** @param {string} key */
const toKebab = (key) =>
  key
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replaceAll("_", "-")
    .toLowerCase();

/** @param {string} val */
function shellQuote(val) {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(val)) return val;
  return `'${val.replaceAll("'", "'\\''")}'`;
}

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
  const pluginReadme =
    /^(?:plugins|packages\/control\/src\/plugins)\/([a-z0-9][a-z0-9-]*)\/README\.md$/.exec(
      resolved,
    );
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
  const shouldStripDark =
    ctx.stripDarkSources ?? ctx.sourceRepoPath !== DARK_SCREENSHOT_KEEP_REPO_PATH;
  const cleaned = shouldStripDark ? text.replace(DARK_SOURCE_TAG_RE, "") : text;
  return cleaned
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
 * while preserving fenced code blocks and inline code spans, and strips dark `<source>`
 * elements on pages other than `manage-plugins-and-themes.md` (Decision #3A).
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
 * Builds the `repoPath -> /docs/.../` URL map from `docs/manifest.json` website entries.
 * @param {string} repoDir
 * @returns {{ manifest: import("@thermite/core/registries").DocsManifest | null; websiteEntries: DocsManifestEntry[]; websiteRouteByRepoPath: Map<string, string> }}
 */
function loadWebsiteDocsManifest(repoDir) {
  const manifestPath = resolve(repoDir, "docs/manifest.json");
  if (!existsSync(manifestPath)) {
    return { manifest: null, websiteEntries: [], websiteRouteByRepoPath: new Map() };
  }
  const manifest = DocsManifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
  const websiteEntries = manifest.entries.filter((e) => e.surfaces.includes("website"));
  const websiteRouteByRepoPath = new Map(
    websiteEntries.map((entry) => [entry.repoPath, resolveWebsiteTarget(entry).urlPath]),
  );
  return { manifest, websiteEntries, websiteRouteByRepoPath };
}

/**
 * Stages `docs/manifest.json` entries with `surfaces.includes("website")` into
 * `packages/website/src/content/docs/docs/` (no-op when zero website entries exist).
 * @param {string} repoDir
 * @param {{ docsOutDir?: string; repoRef?: string }} [opts]
 */
export function stageCanonicalDocs(repoDir, opts = {}) {
  const { websiteEntries, websiteRouteByRepoPath } = loadWebsiteDocsManifest(repoDir);
  if (websiteEntries.length === 0) return { staged: 0 };

  const docsOutDir = resolve(
    opts.docsOutDir ?? resolve(repoDir, "packages/website/src/content/docs/docs"),
  );
  const repoRef = opts.repoRef ?? THERMITE_REPO_REF;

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
        stripDarkSources: entry.repoPath !== DARK_SCREENSHOT_KEEP_REPO_PATH,
      }),
    );
  }
  return { staged: websiteEntries.length };
}

const PLUGIN_HTML_SANITIZE_SCHEMA = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), "picture", "source", "figure", "figcaption"],
  attributes: {
    ...defaultSchema.attributes,
    code: [
      ...(defaultSchema.attributes?.code ?? []),
      /** @type {[string, RegExp]} */ (["className", /^language-[a-z0-9_+-]+$/i]),
    ],
    source: ["srcSet", "media", "type"],
    img: [...(defaultSchema.attributes?.img ?? []), "loading", "decoding", "width", "height"],
    a: [...(defaultSchema.attributes?.a ?? []), "rel"],
  },
};

/** @param {string} candidateUrl */
function isSafeSrcsetUrl(candidateUrl) {
  const url = candidateUrl.trim();
  if (!url) return false;
  if (url.startsWith("//")) return false;
  if (url.startsWith("/") || url.startsWith("./") || url.startsWith("../")) return true;
  if (/^https?:\/\//i.test(url)) return true;
  // Reject any explicit URI scheme (javascript:, data:, vbscript:, etc.)
  return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url);
}

/** @param {string} rawSrcset */
function sanitizeSrcsetValue(rawSrcset) {
  const parts = rawSrcset
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  for (const part of parts) {
    const urlToken = part.split(/\s+/, 1)[0] ?? "";
    if (!isSafeSrcsetUrl(urlToken)) return null;
  }
  return parts.join(", ");
}

const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);

/**
 * Converts rewritten GFM Markdown (such as a plugin `README.md`) into sanitized semantic HTML:
 * - Drops the leading `# H1` (the page header renders `<h1>` already).
 * - Assigns GitHub-compatible heading `id` slugs for `#fragment` links.
 * - Sanitizes unsafe HTML (`<script>`, `on*`, `javascript:` URLs) via `hast-util-sanitize`.
 * - Wraps `<table>` elements in `<div class="tableScroll">` to avoid mobile overflow.
 * - Adds `tabindex="0"` on `<pre>` and `rel="noopener noreferrer"` on external links.
 * @param {string} markdown
 * @returns {string}
 */
export function renderPluginReadmeHtml(markdown) {
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeRaw);
  const rawTree = processor.runSync(processor.parse(markdown));
  const cleanTree = /** @type {HastNode} */ (
    /** @type {unknown} */ (sanitize(/** @type {any} */ (rawTree), PLUGIN_HTML_SANITIZE_SCHEMA))
  );

  // Drop leading H1 so the plugin page keeps a single semantic <h1> in the header.
  if (Array.isArray(cleanTree.children)) {
    const firstElIdx = cleanTree.children.findIndex((child) => child.type === "element");
    if (firstElIdx >= 0 && cleanTree.children[firstElIdx]?.tagName === "h1") {
      cleanTree.children.splice(firstElIdx, 1);
    }
  }

  const slugger = new GithubSlugger();

  /** @param {HastNode} node */
  const enhance = (node) => {
    if (!Array.isArray(node.children)) return;
    /** @type {HastNode[]} */
    const nextChildren = [];
    for (const child of node.children) {
      if (child.type === "element") {
        const tag = child.tagName ?? "";
        if (!child.properties) child.properties = {};
        const props = child.properties;
        if (HEADING_TAGS.has(tag)) {
          const text = hastToString(/** @type {any} */ (child)).trim();
          const slug = text ? slugger.slug(text) : "";
          if (slug) props.id = slug;
          else delete props.id;
        } else {
          if (typeof props.id === "string") {
            delete props.id;
          }
          if (tag === "pre") {
            props.tabIndex = 0;
          } else if (tag === "a" && typeof props.href === "string") {
            if (/^https?:\/\//i.test(props.href)) {
              props.rel = ["noopener", "noreferrer"];
            }
          } else if (tag === "source" && typeof props.srcSet === "string") {
            const safeSrcset = sanitizeSrcsetValue(props.srcSet);
            if (safeSrcset) props.srcSet = safeSrcset;
            else delete props.srcSet;
          }
        }
        enhance(child);
        if (tag === "table") {
          nextChildren.push({
            type: "element",
            tagName: "div",
            properties: { className: ["tableScroll"] },
            children: [child],
          });
          continue;
        }
      }
      nextChildren.push(child);
    }
    node.children = nextChildren;
  };

  enhance(cleanTree);
  return toHtml(/** @type {any} */ (cleanTree)).trim();
}

/**
 * Stages all 20 OSS plugin READMEs (rewritten + sanitized HTML + rewritten Markdown), bundled
 * plugin `/api/<group>/*` action links, and structured integration specs from `plugins/commercial.json`
 * into `packages/website/dist/plugins-staged.json` (git-ignored) for Astro rendering and `llms-full.txt`.
 * @param {string} repoDir
 * @param {{ outFile?: string; repoRef?: string }} [opts]
 * @returns {StagedPluginsPayload}
 */
export function stagePluginDocs(repoDir, opts = {}) {
  const { websiteRouteByRepoPath } = loadWebsiteDocsManifest(repoDir);
  const repoRef = opts.repoRef ?? THERMITE_REPO_REF;

  /** @type {{ plugins: Array<{ name: string; version: string; description: string; license?: string; bundled: boolean; tier?: string; category?: string; provides?: string[]; needs?: string[]; minThermite: string; uiSlots?: string[]; repoPath?: string }> }} */
  const registry = JSON.parse(readFileSync(resolve(repoDir, "plugins/registry.json"), "utf8"));
  /** @type {{ plugins: Array<{ name: string; spec?: CommercialPluginSpec }> }} */
  const commercialCatalog = JSON.parse(
    readFileSync(resolve(repoDir, "plugins/commercial.json"), "utf8"),
  );
  const commercialByName = new Map(commercialCatalog.plugins.map((p) => [p.name, p]));

  /** @type {Map<string, StagedPluginApiAction[]>} */
  const apiActionsByPlugin = new Map();
  for (const spec of BUNDLED_PLUGIN_ACTION_SPECS) {
    const bucket = apiActionsByPlugin.get(spec.pluginId) ?? [];
    bucket.push({
      name: spec.name,
      method: spec.http.method,
      path: spec.http.path,
      summary: spec.summary,
      url: `/api/${actionSlug(spec)}/`,
    });
    apiActionsByPlugin.set(spec.pluginId, bucket);
  }

  /** @type {Record<string, StagedPluginEntry>} */
  const staged = {};
  for (const p of registry.plugins) {
    const isCommercial = p.tier === "pro" || p.tier === "enterprise";
    if (!isCommercial) {
      const repoPath = p.repoPath;
      if (!repoPath) {
        throw new Error(`OSS plugin "${p.name}" in plugins/registry.json is missing repoPath`);
      }
      const readmeRepoPath = `${repoPath}/README.md`;
      const absReadme = resolve(repoDir, readmeRepoPath);
      if (!existsSync(absReadme)) {
        throw new Error(`Missing plugin README for "${p.name}" at ${readmeRepoPath}`);
      }
      const rawMd = readFileSync(absReadme, "utf8");
      const rewrittenMd = rewriteStagedMarkdown(rawMd, {
        sourceRepoPath: readmeRepoPath,
        websiteRouteByRepoPath,
        repoRef,
        stripDarkSources: true,
      });
      staged[p.name] = {
        slug: p.name,
        readmeRepoPath,
        readmeHtml: renderPluginReadmeHtml(rewrittenMd),
        readmeMarkdown: rewrittenMd,
        apiActions: apiActionsByPlugin.get(p.name) ?? [],
        commercialSpec: null,
      };
    } else {
      const commercial = commercialByName.get(p.name);
      if (!commercial?.spec) {
        throw new Error(
          `Commercial plugin "${p.name}" in plugins/commercial.json is missing structured spec metadata`,
        );
      }
      staged[p.name] = {
        slug: p.name,
        readmeRepoPath: null,
        readmeHtml: "",
        readmeMarkdown: "",
        apiActions: [],
        commercialSpec: commercial.spec,
      };
    }
  }

  /** @type {StagedPluginsPayload} */
  const payload = { schemaVersion: 1, plugins: staged };
  const destFile = resolve(
    opts.outFile ?? resolve(repoDir, "packages/website/dist/plugins-staged.json"),
  );
  mkdirSync(dirname(destFile), { recursive: true });
  writeFileSync(destFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return payload;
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

// =============================================================================
// Human-Grade API Reference Schema & Example Helpers
// =============================================================================

/**
 * Unwraps nullable `anyOf`/`oneOf` wrappers (e.g. `{ anyOf: [T, { type: "null" }] }`).
 * @param {unknown} schema
 * @returns {{ primary: Record<string, unknown> | null; nullable: boolean }}
 */
function unwrapNullableSchema(schema) {
  if (!isRecord(schema)) return { primary: null, nullable: false };
  const union = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(union) && union.length > 0) {
    const hasNull = union.some((b) => isRecord(b) && b.type === "null");
    const nonNull = union.filter((b) => isRecord(b) && b.type !== "null");
    if (hasNull && nonNull.length === 1 && isRecord(nonNull[0])) {
      return { primary: nonNull[0], nullable: true };
    }
  }
  return { primary: schema, nullable: false };
}

/**
 * Formats a concise human-readable type label for a JSON Schema node.
 * @param {unknown} schema
 * @returns {string}
 */
export function formatSchemaType(schema) {
  if (!isRecord(schema)) return "unknown";
  if (schema.const !== undefined) return `\`${JSON.stringify(schema.const)}\``;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const vals = schema.enum.slice(0, 8).map((v) => `\`${JSON.stringify(v)}\``);
    return schema.enum.length > 8 ? `${vals.join(" \\| ")} \\| …` : vals.join(" \\| ");
  }
  const union = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(union) && union.length > 0) {
    /** @type {string[]} */
    const parts = [];
    for (const branch of union) {
      const label = formatSchemaType(branch);
      if (!parts.includes(label)) parts.push(label);
    }
    return parts.join(" \\| ");
  }
  if (schema.type === "array") {
    const itemType = isRecord(schema.items) ? formatSchemaType(schema.items) : "unknown";
    if (itemType.includes("\\|")) return `(${itemType})[]`;
    return `${itemType}[]`;
  }
  if (schema.type === "object") {
    if (isRecord(schema.additionalProperties)) {
      return `Record&lt;string, ${formatSchemaType(schema.additionalProperties)}&gt;`;
    }
    return "object";
  }
  if (typeof schema.type === "string") return schema.type;
  return "any";
}

/**
 * Formats constraints and default value for a JSON Schema property node.
 * @param {unknown} schema
 * @returns {string}
 */
function formatSchemaConstraints(schema) {
  if (!isRecord(schema)) return "—";
  const { primary } = unwrapNullableSchema(schema);
  const target = primary ?? schema;
  /** @type {string[]} */
  const parts = [];
  const defVal = schema.default !== undefined ? schema.default : target.default;
  if (defVal !== undefined) parts.push(`default: \`${JSON.stringify(defVal)}\``);
  if (typeof target.minimum === "number" && typeof target.maximum === "number") {
    parts.push(`${target.minimum}..${target.maximum}`);
  } else if (typeof target.minimum === "number") {
    parts.push(`min: ${target.minimum}`);
  } else if (typeof target.maximum === "number") {
    parts.push(`max: ${target.maximum}`);
  }
  if (typeof target.exclusiveMinimum === "number") parts.push(`> ${target.exclusiveMinimum}`);
  if (typeof target.minLength === "number" && typeof target.maxLength === "number") {
    parts.push(`len: ${target.minLength}..${target.maxLength}`);
  } else if (typeof target.minLength === "number") {
    parts.push(`minLen: ${target.minLength}`);
  } else if (typeof target.maxLength === "number") {
    parts.push(`maxLen: ${target.maxLength}`);
  }
  if (typeof target.minItems === "number" && typeof target.maxItems === "number") {
    parts.push(`items: ${target.minItems}..${target.maxItems}`);
  } else if (typeof target.minItems === "number") {
    parts.push(`minItems: ${target.minItems}`);
  } else if (typeof target.maxItems === "number") {
    parts.push(`maxItems: ${target.maxItems}`);
  }
  if (typeof target.pattern === "string") {
    const short = target.pattern.length > 44 ? `${target.pattern.slice(0, 41)}…` : target.pattern;
    parts.push(`pattern: \`${short}\``);
  }
  if (Array.isArray(target.enum) && target.enum.length > 8) {
    parts.push(`${target.enum.length} enum values`);
  }
  return parts.length > 0 ? parts.join("; ") : "—";
}

/**
 * Recursively flattens a JSON Schema object into dotted field rows up to `maxDepth`.
 * Handles nested objects, nullable wrappers, arrays of objects (`foo[].bar`), and object unions.
 * @param {unknown} schema
 * @param {{ maxDepth: number }} opts
 * @returns {SchemaFieldRow[]}
 */
export function flattenSchemaFields(schema, opts) {
  /** @type {SchemaFieldRow[]} */
  const rows = [];
  /** @type {Set<string>} */
  const seenPaths = new Set();

  /**
   * @param {unknown} node
   * @param {string} prefix
   * @param {number} depth
   */
  const walk = (node, prefix, depth) => {
    if (!isRecord(node) || depth > opts.maxDepth) return;
    const props = isRecord(node.properties) ? node.properties : null;
    if (props) {
      const reqSet = new Set(Array.isArray(node.required) ? node.required.map(String) : []);
      for (const [key, rawProp] of Object.entries(props)) {
        if (!isRecord(rawProp)) continue;
        const fieldPath = prefix ? `${prefix}.${key}` : key;
        const hasDefault = rawProp.default !== undefined;
        const isReq = reqSet.has(key) && !hasDefault;
        const desc =
          typeof rawProp.description === "string" && rawProp.description.trim()
            ? rawProp.description.trim()
            : "—";
        if (!seenPaths.has(fieldPath)) {
          seenPaths.add(fieldPath);
          rows.push({
            path: fieldPath,
            type: formatSchemaType(rawProp),
            required: isReq,
            constraints: formatSchemaConstraints(rawProp),
            description: desc,
          });
        }
        if (depth >= opts.maxDepth) continue;
        const { primary } = unwrapNullableSchema(rawProp);
        const child = primary ?? rawProp;
        if (child.type === "object" && isRecord(child.properties)) {
          walk(child, fieldPath, depth + 1);
        } else if (child.type === "array" && isRecord(child.items)) {
          const itemUnwrapped = unwrapNullableSchema(child.items).primary ?? child.items;
          if (itemUnwrapped.type === "object" && isRecord(itemUnwrapped.properties)) {
            walk(itemUnwrapped, `${fieldPath}[]`, depth + 1);
          } else {
            const itemBranches = itemUnwrapped.oneOf ?? itemUnwrapped.anyOf;
            if (Array.isArray(itemBranches)) {
              for (const b of itemBranches) {
                if (isRecord(b) && b.type === "object" && isRecord(b.properties)) {
                  walk(b, `${fieldPath}[]`, depth + 1);
                }
              }
            }
          }
        } else {
          const branches = child.oneOf ?? child.anyOf;
          if (Array.isArray(branches)) {
            for (const b of branches) {
              if (isRecord(b) && b.type === "object" && isRecord(b.properties)) {
                walk(b, fieldPath, depth + 1);
              }
            }
          }
        }
      }
    }
  };

  walk(schema, "", 1);
  return rows;
}

/**
 * Deterministic schema-aware value synthesizer for fallback inputs and realistic output examples.
 * @param {unknown} schema
 * @param {string | undefined} key
 * @param {number} depth
 * @param {{ includeOptional?: boolean; maxDepth?: number }} opts
 * @returns {unknown}
 */
function synthesizeFromSchema(schema, key, depth, opts) {
  const maxDepth = opts.maxDepth ?? 3;
  if (!isRecord(schema) || depth > maxDepth) return {};
  if (schema.const !== undefined) return structuredClone(schema.const);
  if (schema.default !== undefined) return structuredClone(schema.default);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  const branches = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(branches) && branches.length > 0) {
    const firstNonNull = branches.find((b) => isRecord(b) && b.type !== "null");
    if (firstNonNull) return synthesizeFromSchema(firstNonNull, key, depth, opts);
    return null;
  }
  if (schema.type === "boolean") {
    if (key === "ok" || key === "enabled" || key === "ready" || key === "live" || key === "valid") {
      return true;
    }
    return false;
  }
  if (schema.type === "integer" || schema.type === "number") {
    if (typeof schema.minimum === "number") {
      return schema.minimum === 0 && key === "limit" ? 20 : schema.minimum;
    }
    if (typeof schema.exclusiveMinimum === "number") return schema.exclusiveMinimum + 1;
    if (key?.endsWith("Ms")) return 120;
    if (key?.endsWith("Sec")) return 60;
    if (key?.endsWith("Bytes")) return 4096;
    if (key?.endsWith("Count") || key === "total" || key === "limit") return 1;
    return schema.type === "integer" ? 1 : 1.0;
  }
  if (schema.type === "array") {
    const minItems = typeof schema.minItems === "number" ? schema.minItems : 0;
    const wantOne = minItems > 0 || (opts.includeOptional && depth <= 2 && isRecord(schema.items));
    if (wantOne && isRecord(schema.items)) {
      return [synthesizeFromSchema(schema.items, key, depth + 1, opts)];
    }
    return [];
  }
  if (schema.type === "object") {
    if (!isRecord(schema.properties)) return {};
    const req = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
    /** @type {Record<string, unknown>} */
    const out = {};
    const entries = Object.entries(schema.properties);
    let optionalCount = 0;
    for (const [propKey, propSchema] of entries) {
      if (!isRecord(propSchema)) continue;
      const isReq = req.has(propKey);
      if (!isReq) {
        if (
          !opts.includeOptional ||
          depth > 1 ||
          optionalCount >= 4 ||
          propKey === "error" ||
          propKey === "errors" ||
          propKey === "warning" ||
          propKey === "warnings" ||
          propKey === "err"
        ) {
          continue;
        }
        optionalCount += 1;
      }
      out[propKey] = synthesizeFromSchema(propSchema, propKey, depth + 1, opts);
    }
    return out;
  }
  if (schema.type === "null") return null;
  if (key && FIELD_STRING_HINTS[key]) return FIELD_STRING_HINTS[key];
  if (key?.endsWith("At")) return "2026-12-25T12:00:00Z";
  if (key?.endsWith("Url")) return "https://example.com";
  if (key?.endsWith("Id")) return `${key.replace(/Id$/, "").toLowerCase()}_demo`;
  return "demo";
}

/**
 * Resolves a Zod-validated example input object for any Core or Bundled Plugin action.
 * Reuses `EXAMPLES` from `packages/control/src/door/portal.ts` first, then curated overrides,
 * then deterministic schema synthesis.
 * @param {ActionDef} def
 * @returns {Record<string, unknown>}
 */
export function resolveActionExampleInput(def) {
  const fromPortal = EXAMPLES[def.name];
  if (fromPortal) return structuredClone(fromPortal);
  const fromExtra = EXTRA_ACTION_EXAMPLES[def.name];
  if (fromExtra) return structuredClone(fromExtra);
  const schema = actionInputJsonSchema(def, { stripDollarSchema: true });
  const synthesized = synthesizeFromSchema(schema, undefined, 0, {
    includeOptional: false,
    maxDepth: 4,
  });
  return isRecord(synthesized) ? synthesized : {};
}

/**
 * Synthesizes a compact, realistic example response object from an action's output schema.
 * @param {ActionDef} def
 * @returns {Record<string, unknown>}
 */
export function synthesizeExampleOutput(def) {
  const schema = actionOutputJsonSchema(def, { stripDollarSchema: true });
  const synthesized = synthesizeFromSchema(schema, undefined, 0, {
    includeOptional: true,
    maxDepth: 3,
  });
  return isRecord(synthesized) ? synthesized : {};
}

/**
 * Builds the curl command for an endpoint using its validated `exampleInput`.
 * @param {ActionDef} def
 * @param {Record<string, unknown>} exampleInput
 * @param {{ ownerSessionCookie?: boolean }} [opts]
 * @returns {string}
 */
function buildCurlExample(def, exampleInput, opts = {}) {
  const pathParams = extractPathParams(def.http.path);
  const pathParamSet = new Set(pathParams);
  const resolvedPath = def.http.path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_m, pName) => {
    const raw = exampleInput[pName];
    const str = raw !== undefined && raw !== null ? String(raw) : `${pName}_demo`;
    return encodeURIComponent(str);
  });
  /** @type {Record<string, unknown>} */
  const rest = {};
  for (const [k, v] of Object.entries(exampleInput)) {
    if (!pathParamSet.has(k) && v !== undefined) rest[k] = v;
  }
  const isQueryMethod = def.http.method === "GET" || def.http.method === "DELETE";
  let urlExpr = `\${THERMITE_URL:-http://127.0.0.1:8800}${resolvedPath}`;
  if (isQueryMethod) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(rest)) {
      if (Array.isArray(v)) {
        for (const item of v)
          qs.append(k, typeof item === "object" ? JSON.stringify(item) : String(item));
      } else {
        qs.append(k, typeof v === "object" && v !== null ? JSON.stringify(v) : String(v));
      }
    }
    const qStr = qs.toString();
    if (qStr) urlExpr += `?${qStr}`;
  }
  const lines = [];
  if (opts.ownerSessionCookie) {
    lines.push("# Requires an interactive owner browser session cookie (from POST /v1/auth/login)");
  }
  lines.push(`curl -sS -X ${def.http.method} "${urlExpr}" \\`);
  const hasBody = !isQueryMethod && Object.keys(rest).length > 0;
  const authFlag = opts.ownerSessionCookie
    ? "  -b cookies.txt"
    : '  -H "Authorization: Bearer $THERMITE_TOKEN"';
  lines.push(`${authFlag}${hasBody ? " \\" : ""}`);
  if (hasBody) {
    lines.push('  -H "Content-Type: application/json" \\');
    lines.push(`  -d '${JSON.stringify(rest, null, 2).replaceAll("'", "'\\''")}'`);
  }
  return lines.join("\n");
}

/**
 * Builds the copy-paste CLI command for an endpoint using its validated `exampleInput`.
 * @param {CatalogActionEntry} entry
 * @param {Record<string, unknown>} exampleInput
 * @returns {string}
 */
function buildCliExample(entry, exampleInput) {
  /** @type {string[]} */
  const args = [entry.cli.command];
  for (const [k, v] of Object.entries(exampleInput)) {
    if (v === undefined) continue;
    const flag = `--${toKebab(k)}`;
    if (typeof v === "boolean") {
      args.push(`${flag} ${v ? "true" : "false"}`);
    } else if (typeof v === "number") {
      args.push(`${flag} ${String(v)}`);
    } else if (typeof v === "string") {
      args.push(`${flag} ${shellQuote(v)}`);
    } else {
      args.push(`${flag} '${JSON.stringify(v).replaceAll("'", "'\\''")}'`);
    }
  }
  args.push("--json");
  return args.join(" ");
}

/**
 * Builds the Streamable HTTP MCP JSON-RPC 2.0 `tools/call` example.
 * @param {CatalogActionEntry} entry
 * @param {Record<string, unknown>} exampleInput
 * @returns {string}
 */
function buildMcpExample(entry, exampleInput) {
  const payload = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: entry.mcp.tool,
      arguments: exampleInput,
    },
  };
  return [
    'curl -sS -X POST "${THERMITE_URL:-http://127.0.0.1:8800}/mcp" \\',
    '  -H "Authorization: Bearer $THERMITE_TOKEN" \\',
    '  -H "Content-Type: application/json" \\',
    `  -d '${JSON.stringify(payload, null, 2).replaceAll("'", "'\\''")}'`,
  ].join("\n");
}

/**
 * Formats an endpoint-specific Error Responses table generated strictly from `ERROR_HTTP_STATUS`.
 * @param {CatalogActionEntry} entry
 * @param {ActionDef} def
 * @returns {string}
 */
function renderEndpointErrorTable(entry, def) {
  const pathParams = extractPathParams(def.http.path);
  const fullInput = actionInputJsonSchema(def, { stripDollarSchema: true });
  const hasInputs = isRecord(fullInput.properties) && Object.keys(fullInput.properties).length > 0;
  const isMutating = def.http.method !== "GET";
  const targetsResource =
    pathParams.length > 0 ||
    /\.(?:get|update|delete|remove|revoke|resolve|approve|rejudge|invalidate|drain|undrain|retire|uninstall|save|stop|restart|interrupt)$/.test(
      def.name,
    );

  /** @type {ThermiteErrorCode[]} */
  const codes = [];
  if (hasInputs) codes.push("VALIDATION_ERROR");
  codes.push("UNAUTHORIZED", "FORBIDDEN");
  if (targetsResource) codes.push("NOT_FOUND");
  if (isMutating) codes.push("CONFLICT");
  codes.push("RATE_LIMITED", "INTERNAL", "SERVICE_UNAVAILABLE");

  const rows = codes.map((code) => {
    const status = ERROR_HTTP_STATUS[code];
    const meta = ERROR_CODE_DOCS[code];
    const when =
      code === "FORBIDDEN"
        ? `Caller lacks \`${entry.capability}\` or resource scope, or called from a blocked internal agent principal (\`run_worker\` / \`run_advisor\`).`
        : meta.when;
    return `| \`${status}\` | \`${code}\` | ${escCell(when)} |`;
  });
  return ["| HTTP Status | Error Code | When it occurs |", "| --- | --- | --- |", ...rows].join(
    "\n",
  );
}

/**
 * Renders a complete human-grade Markdown page for a single Core or Bundled Plugin action.
 * @param {CatalogActionEntry} entry
 * @param {ActionDef} def
 * @param {string | undefined} bundledPluginId
 * @returns {{ title: string; description: string; body: string }}
 */
export function renderActionPageMarkdown(entry, def, bundledPluginId) {
  const pathParams = extractPathParams(def.http.path);
  const fullInputSchema = actionInputJsonSchema(def, { stripDollarSchema: true });
  const bodyOrQuerySchema = actionInputJsonSchema(def, {
    omitPathParams: true,
    stripDollarSchema: true,
  });
  const outputSchema = actionOutputJsonSchema(def, { stripDollarSchema: true });
  const exampleInput = resolveActionExampleInput(def);
  const exampleOutput = synthesizeExampleOutput(def);
  const statusNum = def.http.status ?? 200;
  const statusText = HTTP_STATUS_TEXT[statusNum] ?? "OK";

  const allowedProfiles = ALLOWED_PROFILE_ORDER.filter(([k]) => entry.policyCoverage[k]).map(
    ([, label]) => `\`${label}\``,
  );
  const isOwnerSessionOnly = def.name === "plugins.update";
  const profilesValue =
    def.name === "machines.enroll"
      ? `${allowedProfiles.join(" · ")} (or one-time runner join token)`
      : def.name === "plugins.update"
        ? "`owner` *(interactive browser session cookie required; Bearer tokens, MCP calls, and web pairing receive `403`)*"
        : def.name === "plugins.install"
          ? `${allowedProfiles.join(" · ")} *(Git URL installs require an interactive owner browser session cookie; slug installs accept owner Bearer tokens)*`
          : allowedProfiles.length > 0
            ? allowedProfiles.join(" · ")
            : "`owner`";

  const mcpHints = [
    entry.mcp.readOnly ? "read-only" : null,
    entry.mcp.destructive ? "destructive" : null,
  ].filter(Boolean);
  const mcpValue = entry.mcp.exposed
    ? `\`${entry.mcp.tool}\`${mcpHints.length ? ` (${mcpHints.join(", ")})` : ""}`
    : "Unavailable";

  const sourceValue = bundledPluginId
    ? `Bundled plugin ([\`${bundledPluginId}\`](/plugins/${bundledPluginId}/))`
    : "Core (`CORE_ACTIONS`)";

  const cliDisplay =
    bundledPluginId && !entry.cli.command.startsWith("thermite plugin ")
      ? `\`${entry.cli.command}\` (or \`thermite plugin ${entry.cli.command.replace(/^thermite\s+/, "")}\`)`
      : `\`${entry.cli.command}\``;

  /** @type {string[]} */
  const sections = [entry.summary];
  const trimmedDesc = def.description?.trim();
  if (trimmedDesc && trimmedDesc !== entry.summary.trim()) {
    sections.push(trimmedDesc);
  }

  // Metadata table
  sections.push(
    [
      "| Property | Value |",
      "| --- | --- |",
      `| **Method & Path** | \`${entry.http.method} ${entry.http.path}\` (\`${statusNum} ${statusText}\`) |`,
      `| **Capability** | \`${entry.capability}\` |`,
      `| **Allowed \`PolicyGrant\` Profiles** | ${profilesValue} *(internal \`run_worker\` / \`run_advisor\` always denied)* |`,
      `| **CLI Command** | ${cliDisplay} |`,
      `| **MCP Tool** | ${mcpValue} |`,
      `| **Idempotent** | ${entry.idempotent ? "Yes" : "No"} |`,
      `| **Source** | ${sourceValue} |`,
    ].join("\n"),
  );

  // Path parameters table
  if (pathParams.length > 0) {
    const fullProps = isRecord(fullInputSchema.properties) ? fullInputSchema.properties : {};
    const pathRows = pathParams.map((pName) => {
      const pSchema = isRecord(fullProps[pName]) ? fullProps[pName] : { type: "string" };
      const desc =
        typeof pSchema.description === "string" && pSchema.description.trim()
          ? pSchema.description.trim()
          : `Route parameter \`${pName}\`.`;
      return `| \`${pName}\` | ${formatSchemaType(pSchema)} | Yes | ${escCell(desc)} |`;
    });
    sections.push(
      "## Path parameters",
      [
        "| Parameter | Type | Required | Description |",
        "| --- | --- | --- | --- |",
        ...pathRows,
      ].join("\n"),
    );
  }

  // Query parameters (GET/DELETE) OR Request body (POST/PATCH/PUT) — depth 3
  const isQuery = entry.http.method === "GET" || entry.http.method === "DELETE";
  const inputRows = flattenSchemaFields(bodyOrQuerySchema, { maxDepth: 3 });
  sections.push(isQuery ? "## Query parameters" : "## Request body");
  if (inputRows.length === 0) {
    sections.push(
      isQuery
        ? "_This endpoint takes no query parameters._"
        : "_This endpoint takes no JSON request body._",
    );
  } else {
    sections.push(
      [
        "| Field | Type | Required | Constraints / Default | Description |",
        "| --- | --- | --- | --- | --- |",
        ...inputRows.map(
          (r) =>
            `| \`${r.path}\` | ${r.type} | ${r.required ? "Yes" : "No"} | ${escCell(r.constraints)} | ${escCell(r.description)} |`,
        ),
      ].join("\n"),
    );
  }

  // Response fields table (depth 1-2)
  const outputRows = flattenSchemaFields(outputSchema, { maxDepth: 2 });
  sections.push(`## Response fields (\`${statusNum} ${statusText}\`)`);
  if (outputRows.length === 0) {
    sections.push("_Returns an empty JSON object._");
  } else {
    sections.push(
      [
        "| Field | Type | Description |",
        "| --- | --- | --- |",
        ...outputRows.map((r) => `| \`${r.path}\` | ${r.type} | ${escCell(r.description)} |`),
      ].join("\n"),
    );
  }

  // Copy-paste examples (REST curl, CLI, MCP tools/call, Example JSON Response)
  if (isOwnerSessionOnly) {
    sections.push(
      "## Examples",
      "This endpoint enforces the interactive owner browser session boundary (`isOwnerSessionAuth`). Bearer tokens (including CLI `THERMITE_TOKEN` and MCP clients) and web-paired sessions receive `403 FORBIDDEN`.",
      "### REST (`curl` with owner session cookie)",
      `\`\`\`sh\n${buildCurlExample(def, exampleInput, { ownerSessionCookie: true })}\n\`\`\``,
    );
  } else {
    sections.push(
      "## Examples",
      "### REST (`curl`)",
      `\`\`\`sh\n${buildCurlExample(def, exampleInput)}\n\`\`\``,
      "### CLI",
      `\`\`\`sh\n${buildCliExample(entry, exampleInput)}\n\`\`\``,
    );
    if (entry.mcp.exposed) {
      sections.push(
        "### MCP (`POST /mcp`)",
        `\`\`\`sh\n${buildMcpExample(entry, exampleInput)}\n\`\`\``,
      );
    }
  }
  sections.push(
    `### Example response (\`${statusNum} ${statusText}\`)`,
    `\`\`\`json\n${JSON.stringify(exampleOutput, null, 2)}\n\`\`\``,
  );

  // Error responses generated directly from ERROR_HTTP_STATUS
  sections.push("## Error responses", renderEndpointErrorTable(entry, def));

  // Collapsible raw JSON Schema excluded from Pagefind and llms-small.txt minification
  const rawInputLabel =
    pathParams.length > 0
      ? isQuery
        ? "Query Input JSON Schema (path parameters omitted)"
        : "Request Body JSON Schema (path parameters omitted)"
      : "Input JSON Schema";
  sections.push(
    [
      "<details data-pagefind-ignore>",
      "<summary>Raw Input &amp; Output JSON Schema</summary>",
      "",
      `#### ${rawInputLabel}`,
      "",
      "```json",
      JSON.stringify(bodyOrQuerySchema, null, 2),
      "```",
      "",
      "#### Output JSON Schema",
      "",
      "```json",
      JSON.stringify(outputSchema, null, 2),
      "```",
      "",
      "</details>",
    ].join("\n"),
  );

  return {
    title: entry.name,
    description: entry.summary,
    body: sections.join("\n\n"),
  };
}

/**
 * Categorizes special non-action routes for clean tables on `/api/` and `/api/authentication-and-protocols/`.
 * @param {readonly SpecialEndpointEntry[]} specialEndpoints
 * @returns {Array<{ label: string; items: SpecialEndpointEntry[] }>}
 */
function groupSpecialEndpoints(specialEndpoints) {
  /** @type {Array<{ label: string; match: (e: SpecialEndpointEntry) => boolean; items: SpecialEndpointEntry[] }>} */
  const buckets = [
    { label: "Auth & owner sessions", match: (e) => e.id.startsWith("auth."), items: [] },
    {
      label: "Provider credentials & OAuth sign-in",
      match: (e) => e.id.startsWith("providers."),
      items: [],
    },
    { label: "Git credentials", match: (e) => e.id.startsWith("git."), items: [] },
    {
      label: "Live SSE, streaming exports & WebSocket bus",
      match: (e) =>
        e.id === "runs.live" ||
        e.id === "logs.live" ||
        e.id === "explorer.export" ||
        e.id === "system.nats",
      items: [],
    },
    {
      label: "Git Smart HTTP mirrors & runner artifacts",
      match: (e) => e.id === "system.git" || e.id === "runs.git" || e.id === "jobs.artifact_upload",
      items: [],
    },
    { label: "System, runner preflight & MCP transport", match: () => true, items: [] },
  ];
  for (const ep of specialEndpoints) {
    const target = buckets.find((b) => b.match(ep));
    target?.items.push(ep);
  }
  return buckets.filter((b) => b.items.length > 0).map(({ label, items }) => ({ label, items }));
}

/**
 * Sanitizes a generated `ApiCatalog` so input schemas contain zero `readOnly: true` or
 * `MAX_SAFE_INTEGER` noise, output schemas strip safe-int noise, `description` is attached,
 * and every action carries a Zod-validated `exampleInput`.
 * @param {ReturnType<typeof buildApiCatalog>} rawCatalog
 * @returns {ReturnType<typeof buildApiCatalog>}
 */
export function buildSanitizedWebsiteCatalog(rawCatalog) {
  const actions = rawCatalog.actions.map((entry) => {
    const def = ACTION_DEF_BY_NAME.get(entry.name);
    if (!def) return entry;
    return {
      ...entry,
      ...(def.description ? { description: def.description } : {}),
      inputSchema: actionInputJsonSchema(def, { stripDollarSchema: true }),
      outputSchema: actionOutputJsonSchema(def, { stripDollarSchema: true }),
      exampleInput: resolveActionExampleInput(def),
    };
  });
  const specialEndpoints = rawCatalog.specialEndpoints.map((ep) => ({
    ...ep,
    ...(ep.inputSchema
      ? {
          inputSchema: sanitizeJsonSchema(ep.inputSchema, {
            stripDollarSchema: true,
            stripReadOnly: true,
            stripSafeIntBounds: true,
          }),
        }
      : {}),
    ...(ep.outputSchema
      ? {
          outputSchema: sanitizeJsonSchema(ep.outputSchema, {
            stripDollarSchema: true,
            stripReadOnly: false,
            stripSafeIntBounds: true,
          }),
        }
      : {}),
  }));
  return {
    ...rawCatalog,
    actions,
    specialEndpoints,
  };
}

/**
 * Sanitizes a generated OpenAPI 3.1 document so parameters and requestBodies contain zero
 * `readOnly: true`, responses and inputs contain zero `MAX_SAFE_INTEGER` noise, and
 * `ActionDef.description` is preserved on operations.
 * @param {Record<string, unknown>} rawSpec
 * @returns {Record<string, unknown>}
 */
export function buildSanitizedWebsiteOpenApi(rawSpec) {
  const spec = structuredClone(rawSpec);
  const paths = isRecord(spec.paths) ? spec.paths : {};
  for (const pathItem of Object.values(paths)) {
    if (!isRecord(pathItem)) continue;
    for (const op of Object.values(pathItem)) {
      if (!isRecord(op)) continue;
      if (typeof op.operationId === "string") {
        const def = ACTION_DEF_BY_NAME.get(op.operationId);
        if (def?.description && !op.description) op.description = def.description;
      }
      if (Array.isArray(op.parameters)) {
        for (const param of op.parameters) {
          if (isRecord(param) && isRecord(param.schema)) {
            param.schema = sanitizeJsonSchema(param.schema, {
              stripDollarSchema: true,
              stripReadOnly: true,
              stripSafeIntBounds: true,
            });
          }
        }
      }
      if (isRecord(op.requestBody) && isRecord(op.requestBody.content)) {
        const jsonMedia = op.requestBody.content["application/json"];
        if (isRecord(jsonMedia) && isRecord(jsonMedia.schema)) {
          jsonMedia.schema = sanitizeJsonSchema(jsonMedia.schema, {
            stripDollarSchema: true,
            stripReadOnly: true,
            stripSafeIntBounds: true,
          });
        }
      }
      if (isRecord(op.responses)) {
        for (const resp of Object.values(op.responses)) {
          if (isRecord(resp) && isRecord(resp.content)) {
            const jsonMedia = resp.content["application/json"];
            if (isRecord(jsonMedia) && isRecord(jsonMedia.schema)) {
              jsonMedia.schema = sanitizeJsonSchema(jsonMedia.schema, {
                stripDollarSchema: true,
                stripReadOnly: false,
                stripSafeIntBounds: true,
              });
            }
          }
        }
      }
    }
  }
  return spec;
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

  // Only this ignored collection is generated. Delete stale action pages after a rename.
  rmSync(apiDir, { force: true, recursive: true });

  const { summary } = catalog;
  const coreCount = CORE_ACTIONS.length;
  const bundledCount = BUNDLED_PLUGIN_ACTION_SPECS.length;

  /** @type {Map<string, CatalogActionEntry[]>} */
  const coreGrouped = new Map();
  /** @type {Map<string, CatalogActionEntry[]>} */
  const bundledGrouped = new Map();

  for (const entry of catalog.actions) {
    const def = ACTION_DEF_BY_NAME.get(entry.name);
    if (!def) continue;
    const bundledPluginId = BUNDLED_PLUGIN_BY_ACTION.get(entry.name);
    const targetMap = bundledPluginId ? bundledGrouped : coreGrouped;
    const groupKey = bundledPluginId ?? entry.group;
    const bucket = targetMap.get(groupKey) ?? [];
    bucket.push(entry);
    targetMap.set(groupKey, bucket);

    const rendered = renderActionPageMarkdown(entry, def, bundledPluginId);
    page(actionSlug(entry), rendered.title, [rendered.body], {
      description: rendered.description,
    });
  }

  // 1. `/api/authentication-and-protocols/` — comprehensive protocol guide
  const errorStatusRows = /** @type {ThermiteErrorCode[]} */ (Object.keys(ERROR_HTTP_STATUS))
    .sort((a, b) => ERROR_HTTP_STATUS[a] - ERROR_HTTP_STATUS[b])
    .map((code) => {
      const status = ERROR_HTTP_STATUS[code];
      const info = ERROR_CODE_DOCS[code];
      return `| \`${status}\` | \`${code}\` | ${escCell(info.when)} |`;
    });
  const specialGroups = groupSpecialEndpoints(catalog.specialEndpoints);
  const specialTablesMd = specialGroups
    .map(
      (grp) =>
        `### ${grp.label}\n\n` +
        [
          "| Method & Path | Auth | Summary |",
          "| --- | --- | --- |",
          ...grp.items.map(
            (ep) => `| \`${ep.method} ${ep.path}\` | \`${ep.auth}\` | ${escCell(ep.summary)} |`,
          ),
        ].join("\n"),
    )
    .join("\n\n");

  page(
    "authentication-and-protocols",
    "Authentication & Protocols",
    [
      "All Thermite Control API surfaces share one base URL (`$THERMITE_URL`, default `http://127.0.0.1:8800`), one error envelope, and one composable `PolicyGrant` authorization layer across REST (`/v1/*`), Streamable HTTP MCP (`POST /mcp`), Live SSE, and the `thermite` CLI.",
      "## Authentication",
      "Control accepts two caller authentication mechanisms:",
      [
        "- **Interactive browser session cookie (`thermite_session`):** `HttpOnly` cookie issued by `POST /v1/auth/bootstrap` (first run) or `POST /v1/auth/login`. Used by the Control web UI and `/docs` Try-It Portal.",
        "- **Bearer `PolicyGrant` token (`Authorization: Bearer thm_tok_...`):** Stateless scoped API token minted via **Setup › Policy & Grants** or [`tokens.create`](/api/tokens/create/). Use Bearer tokens for `curl`, CI pipelines, the `thermite` CLI (`THERMITE_TOKEN`), and external MCP clients.",
      ].join("\n"),
      '```sh\nexport THERMITE_URL="http://127.0.0.1:8800"\nexport THERMITE_TOKEN="thm_tok_..."\n\ncurl -sS "$THERMITE_URL/v1/auth/me" \\\n  -H "Authorization: Bearer $THERMITE_TOKEN"\n```',
      "### Owner-session credential boundary (`isOwnerSessionAuth`)",
      "Routes that ingest, rotate, redirect, or delete owner credentials, sealed provider/Git secrets, or executable remote plugin code require an **interactive owner browser session cookie** and reject Bearer tokens with `403 FORBIDDEN` (even `autonomous_delegate` tokens that hold `settings:*` or owner-profile Bearer tokens). This boundary covers `/v1/auth/profile`, `/v1/auth/password`, `POST/DELETE /v1/providers`, `POST /v1/providers/test`, `PATCH /v1/providers/:providerId/{endpoint,credentials}`, `/v1/providers/signin/*`, `/v1/git/credentials*`, `POST /v1/plugins/:name/update`, and Git-URL `POST /v1/plugins/install`.",
      "### Structural denial for internal run agents",
      "Internal `run_worker` and `run_advisor` principals are unconditionally denied (`403 FORBIDDEN`) across every Control Door REST, MCP, and plugin route regardless of grant. Workers interact exclusively through sandboxed harness tools and cannot read or mutate Control verdicts, secrets, or promotions.",
      "## Response envelope & error codes",
      "Successful calls return typed JSON directly with HTTP `200 OK` (`201 Created` or `202 Accepted` where declared on the endpoint). Failures return a consistent error envelope:",
      '```json\n{\n  "error": {\n    "code": "VALIDATION_ERROR",\n    "message": "Validation failed.",\n    "status": 400,\n    "details": { "issues": [] }\n  }\n}\n```',
      "Every HTTP status code returned by Control maps directly from `ERROR_HTTP_STATUS` (`packages/core/src/errors.ts`):",
      ["| HTTP Status | Error Code | Meaning |", "| --- | --- | --- |", ...errorStatusRows].join(
        "\n",
      ),
      "Endpoints marked **Idempotent: Yes** are safe to retry on transient network or `503` errors without duplicating side effects.",
      "## Pagination & filtering",
      "List endpoints accept bounded query filters such as `limit`, `offset`, `fromMs`, `toMs`, and `sinceSeq` (see each endpoint's Query Parameters table). Opaque keyset **`cursor` pagination** (`cursor` query parameter returning `nextCursor`) is implemented on the three high-volume telemetry endpoints:",
      [
        "- [`logs.query`](/api/logs/query/) (`GET /v1/logs`)",
        "- [`attempts.logs`](/api/attempts/logs/) (`GET /v1/runs/:runId/attempts/:attemptId/logs`)",
        "- [`llm_requests.list`](/api/llm-requests/list/) (`GET /v1/llm-requests`)",
      ].join("\n"),
      "In addition, bundled [`thermy.sessions_list`](/api/thermy/sessions-list/) paginates older chat sessions with `before` / `next` cursors.",
      "## Live Server-Sent Events (SSE)",
      "Control exposes two authenticated `text/event-stream` SSE endpoints (both require `runs:read` and emit `: ping` keepalive comments every 15 seconds):",
      "### 1. Run live stream (`GET /v1/runs/:runId/live`)",
      "Streams real-time NATS live subjects for a single run (`event: connected`, an initial `event: snapshot` containing the latest buffered state and `lastSeq` when available, followed by `event: live` frames carrying `{ subject, data, at }`).",
      '```sh\ncurl -N -H "Authorization: Bearer $THERMITE_TOKEN" \\\n  "${THERMITE_URL:-http://127.0.0.1:8800}/v1/runs/run_demo/live"\n```',
      "### 2. Unified telemetry tail (`GET /v1/logs/live`)",
      "Streams scrubbed logs, domain events, and LLM metadata (request/response bodies stripped) filtered by the caller's `PolicyGrant` scope. Supports query filters (`runId`, `campaignId`, `attemptId`, `source`, `stream`, `level`, `machineId`, `laneId`, `modelId`, `providerId`, `outcome`, `exclude`, and Explorer syntax `q`). Emits `event: connected` followed by `event: log` frames.",
      '```sh\ncurl -N -H "Authorization: Bearer $THERMITE_TOKEN" \\\n  "${THERMITE_URL:-http://127.0.0.1:8800}/v1/logs/live?runId=run_demo&level=error,warn"\n```',
      "**Reconnect behavior:** Control does not currently replay missed SSE frames via `Last-Event-ID`. On reconnect, `GET /v1/runs/:runId/live` emits a fresh `snapshot` frame; to backfill durable history without gaps, query [`events.list`](/api/events/list/) with `sinceSeq` or [`logs.query`](/api/logs/query/) with `fromMs`.",
      "## Streamable HTTP MCP (`POST /mcp`)",
      "Every Core and enabled plugin action is automatically exposed over Streamable HTTP JSON-RPC 2.0 at `POST /mcp`. Tool discovery (`tools/list`) is dynamically filtered to only the tools allowed by the caller's `PolicyGrant`.",
      '```sh\n# 1. Initialize an MCP session\ncurl -sS -X POST "${THERMITE_URL:-http://127.0.0.1:8800}/mcp" \\\n  -H "Authorization: Bearer $THERMITE_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d \'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"my-client","version":"1.0.0"}}}\'\n\n# 2. Discover tools permitted by your token\ncurl -sS -X POST "${THERMITE_URL:-http://127.0.0.1:8800}/mcp" \\\n  -H "Authorization: Bearer $THERMITE_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d \'{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\'\n\n# 3. Invoke an action via tools/call\ncurl -sS -X POST "${THERMITE_URL:-http://127.0.0.1:8800}/mcp" \\\n  -H "Authorization: Bearer $THERMITE_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d \'{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"campaigns_list","arguments":{}}}\'\n```',
      "External Streamable HTTP MCP client configuration:",
      '```json\n{\n  "mcpServers": {\n    "thermite": {\n      "type": "http",\n      "url": "http://127.0.0.1:8800/mcp",\n      "headers": {\n        "Authorization": "Bearer ${THERMITE_TOKEN}"\n      }\n    }\n  }\n}\n```',
      "## Two-step campaign launch flow",
      "Creating a campaign definition and launching a run are intentionally separate actions so one validated `thermite.yaml` can be launched repeatedly across different hardware pools or model overrides:",
      '```sh\n# Step 1: Create the campaign from thermite.yaml\ncurl -sS -X POST "${THERMITE_URL:-http://127.0.0.1:8800}/v1/campaigns" \\\n  -H "Authorization: Bearer $THERMITE_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d \'{"name":"matmul-cpu-demo","yaml":"name: matmul-cpu-demo\\nmode: hill_climb\\n"}\'\n\n# Step 2: Start a run for the returned campaign.id\ncurl -sS -X POST "${THERMITE_URL:-http://127.0.0.1:8800}/v1/campaigns/cmp_demo/runs" \\\n  -H "Authorization: Bearer $THERMITE_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d \'{"live":true}\'\n```',
      "## Special non-action routes",
      `Control exposes ${summary.nonMcpEndpoints} non-action HTTP/WebSocket routes outside \`CORE_ACTIONS\` for auth, sealed credential setup, streaming SSE/exports, Git Smart HTTP runner clones, and NATS tunneling:`,
      specialTablesMd,
    ],
    {
      description:
        "Authentication (cookie vs Bearer PolicyGrant tokens), error codes, cursor pagination, live SSE streams, Streamable HTTP MCP, and special non-action routes.",
      sidebar: { label: "Auth & Protocols", order: 1 },
    },
  );

  // 2. `/api/index.md` — concise overview + grouped index for all default-on actions
  /** @type {string[]} */
  const overview = [
    `Use the same **${summary.totalActions} default-on actions** (${coreCount} Core + ${bundledCount} Bundled Control Plugin actions) across REST (\`/v1/*\`), policy-filtered Streamable HTTP MCP (\`POST /mcp\`), and the \`thermite\` CLI. Control also serves its live catalog (including any installed external plugins) at \`/v1/catalog.json\`, its OpenAPI 3.1 schema at \`/v1/openapi.json\`, and an interactive Try-It Portal at \`/docs\`.`,
    [
      "- [Authentication & Protocols](/api/authentication-and-protocols/) — Bearer tokens vs. session cookies, error codes, cursor pagination, Live SSE (`/v1/runs/:runId/live` & `/v1/logs/live`), Streamable HTTP MCP, and special non-action routes",
      "- [CLI & Host Commands](/api/cli/) — ergonomic CLI workflows, dynamic `thermite plugin` dispatch, and host lifecycle commands",
      `- [OpenAPI 3.1 JSON](/api/openapi.json) — static OpenAPI spec for all ${summary.totalActions} default-on actions`,
      "- [API Catalog JSON](/api/catalog.json) — static catalog with sanitized schemas, examples, and `PolicyGrant` coverage",
    ].join("\n"),
    "## Quick start: create a campaign and start a run",
    "Authenticate with a scoped `PolicyGrant` Bearer token minted in **Setup › Policy & Grants** (or via [`tokens.create`](/api/tokens/create/)):",
    '```sh\nexport THERMITE_URL="http://127.0.0.1:8800"\nexport THERMITE_TOKEN="thm_tok_..."\n\n# 1. Register a campaign from thermite.yaml\ncurl -sS -X POST "$THERMITE_URL/v1/campaigns" \\\n  -H "Authorization: Bearer $THERMITE_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d \'{"name":"matmul-cpu-demo","yaml":"name: matmul-cpu-demo\\nmode: hill_climb\\n"}\'\n\n# 2. Launch a run for the created campaignId\ncurl -sS -X POST "$THERMITE_URL/v1/campaigns/cmp_demo/runs" \\\n  -H "Authorization: Bearer $THERMITE_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d \'{"live":true}\'\n```',
    "## Policy profiles",
    "Every action checks one capability through `@thermite/core/policy` (`evaluatePolicy`). Internal run agents (`run_worker` and `run_advisor`) are structurally blocked (`403 FORBIDDEN`) from the Control Door regardless of grant.",
    [
      "| Profile / Principal | Kind | Allowed Actions | Coverage | Summary |",
      "| --- | --- | --- | --- | --- |",
      ...PROFILE_ROWS.map(([key, scope, notes]) => {
        const count = summary.byProfile[key] ?? 0;
        const pct =
          summary.totalActions === 0 ? 0 : Math.round((count / summary.totalActions) * 100);
        return `| \`${key}\` | ${scope} | **${count} / ${summary.totalActions}** | ${pct}% | ${escCell(notes)} |`;
      }),
    ].join("\n"),
    `## Core API (${coreCount} actions)`,
  ];

  /** @type {string[]} */
  const canonicalCoreGroups = API_RESOURCE_GROUPS.map((g) => g.id);
  const canonicalCoreSet = new Set(canonicalCoreGroups);
  const orderedCoreGroups = [
    ...canonicalCoreGroups.filter((id) => coreGrouped.has(id)),
    ...[...coreGrouped.keys()].filter((id) => !canonicalCoreSet.has(id)).sort(),
  ];

  for (const group of orderedCoreGroups) {
    const actions = coreGrouped.get(group) ?? [];
    overview.push(
      `### ${group}`,
      actions
        .map(
          (a) =>
            `- [\`${a.name}\`](/api/${actionSlug(a)}/) (\`${a.http.method} ${a.http.path}\`) — ${a.summary}`,
        )
        .join("\n"),
    );
  }

  overview.push(
    `## Bundled Plugin Actions (${bundledCount} actions)`,
    "Thermite ships six default-on Control plugins whose actions are registered through the same single action surface and invoked via REST, MCP, or `thermite plugin <group> <action>`.",
  );

  for (const pluginGrp of BUNDLED_PLUGIN_GROUPS) {
    const actions = bundledGrouped.get(pluginGrp.id) ?? [];
    if (actions.length === 0) continue;
    overview.push(
      `### ${pluginGrp.id}`,
      `Plugin documentation: [\`${pluginGrp.id}\`](/plugins/${pluginGrp.id}/) (${pluginGrp.label}).`,
      actions
        .map(
          (a) =>
            `- [\`${a.name}\`](/api/${actionSlug(a)}/) (\`${a.http.method} ${a.http.path}\`) — ${a.summary}`,
        )
        .join("\n"),
    );
  }

  overview.push(
    "## Special non-action routes",
    `See [Authentication & Protocols](/api/authentication-and-protocols/#special-non-action-routes) for detailed auth rules across all ${summary.nonMcpEndpoints} non-action HTTP/WebSocket endpoints:`,
    [
      "| Method & Path | Group | Auth | Summary |",
      "| --- | --- | --- | --- |",
      ...catalog.specialEndpoints.map(
        (e) =>
          `| \`${e.method} ${e.path}\` | \`${e.group}\` | \`${e.auth}\` | ${escCell(e.summary)} |`,
      ),
    ].join("\n"),
  );

  page("index", "REST, MCP and CLI", overview, {
    description: `Complete REST, Streamable HTTP MCP, and CLI reference for all ${summary.totalActions} default-on Thermite Core and Bundled Plugin actions.`,
    sidebar: { label: "Overview", order: 0 },
  });

  // 3. `/api/cli/` — ergonomic CLI, runner join CLI, installer scripts & host wrapper commands
  page("cli", "CLI & Host Commands", renderCliPageSections(catalog, coreCount, bundledCount), {
    description:
      "First-class ergonomic CLI workflows, thermite join / join.sh runner enrollment CLI, setup.sh host installer, thermite-runner daemon flags, and host lifecycle wrapper commands.",
    sidebar: { label: "CLI & Host Commands", order: 2 },
  });
}

/**
 * Formats a CLI flag schema entry from `@thermite/cli`'s `ERGONOMIC_COMMANDS` for Markdown tables.
 * @param {string} key
 * @param {{ type?: string; enum?: readonly unknown[]; items?: { type?: string } }} prop
 * @returns {{ flag: string; type: string }}
 */
function formatErgonomicFlag(key, prop) {
  const kebab = toKebab(key);
  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    return {
      flag: `\`--${kebab}\``,
      type: prop.enum.map((v) => `\`${String(v)}\``).join(" \\| "),
    };
  }
  if (prop.type === "boolean") return { flag: `\`--${kebab}\``, type: "boolean" };
  if (prop.type === "integer") return { flag: `\`--${kebab}\``, type: "integer" };
  if (prop.type === "array") {
    return { flag: `\`--${kebab}\``, type: `${prop.items?.type ?? "string"}[]` };
  }
  return { flag: `\`--${kebab}\``, type: prop.type ?? "string" };
}

/**
 * Builds the Markdown sections for `/api/cli/` directly from `@thermite/cli` (`ERGONOMIC_COMMANDS`
 * & `ERGONOMIC_CLI_COMMANDS`) and the shared host/installer definitions in `generate-api-docs.mjs`.
 * @param {ReturnType<typeof buildApiCatalog>} catalog
 * @param {number} [coreCount]
 * @param {number} [bundledCount]
 * @returns {string[]}
 */
export function renderCliPageSections(
  catalog,
  coreCount = CORE_ACTIONS.length,
  bundledCount = BUNDLED_PLUGIN_ACTION_SPECS.length,
) {
  const joinCmd = ERGONOMIC_COMMANDS.find((c) => c.path.join(" ") === "join");
  const joinFlagRows = [
    "| `<controlUrl>` | positional (direct join) | `THERMITE_URL` | Control base URL (e.g. `https://control.example.com`) when joining with `--token`. |",
    "| `--token <tok>` | string (global flag) | `THERMITE_JOIN_TOKEN` | Single-use `thm_join_...` token minted by **Compute › Add machine** or `thermite machine token`. Prefer `THERMITE_JOIN_TOKEN` in automation so secrets stay out of `ps` argv. |",
    ...Object.entries(joinCmd?.flags ?? {}).map(([key, prop]) => {
      const formatted = formatErgonomicFlag(key, prop);
      const meta = JOIN_FLAG_DESCRIPTIONS[key];
      const envCell = meta?.env ? `\`${meta.env}\`` : "—";
      const desc = meta?.description ?? "Optional CLI flag.";
      return `| ${formatted.flag} | ${formatted.type} | ${envCell} | ${escCell(desc)} |`;
    }),
  ];

  const ergonomicFlagRows = ERGONOMIC_COMMANDS.map((cmd) => {
    const entries = Object.entries(cmd.flags);
    const reqSet = new Set(cmd.required ?? []);
    const flagSummary =
      entries.length === 0
        ? "*(no command-specific flags)*"
        : entries
            .map(([key, prop]) => {
              const kebab = toKebab(key);
              const reqMark = reqSet.has(key) ? " *(required)*" : "";
              const enumHint =
                Array.isArray(prop.enum) && prop.enum.length > 0
                  ? ` (\`${prop.enum.join("|")}\`)`
                  : prop.type === "boolean"
                    ? ""
                    : prop.type === "array"
                      ? " `...`"
                      : "";
              return `\`--${kebab}\`${enumHint}${reqMark}`;
            })
            .join(", ");
    return `| **\`thermite ${cmd.path.join(" ")}\`** | ${flagSummary} |`;
  });

  return [
    `In addition to auto-generated commands for all ${catalog.summary.totalActions} default-on actions (${coreCount} Core + ${bundledCount} Bundled Plugins) in the [REST, MCP and CLI reference](/api/), Thermite ships four CLI layers: the unified \`thermite\` CLI (\`packages/cli\`), the runner enrollment CLI (\`thermite join\` / \`thermite pair\` and standalone [join.sh](/join.sh)), the host lifecycle wrapper (\`deploy/thermite\`, installed by [setup.sh](/setup.sh)), and the \`thermite-runner\` daemon binary (\`packages/runner\`). Pass \`--json\` to CLI commands for machine-readable output. See [Authentication & Protocols](/api/authentication-and-protocols/) for \`THERMITE_TOKEN\` setup.`,
    "## Global flags & environment",
    [
      "| Flag | Environment Fallback | Purpose |",
      "| --- | --- | --- |",
      "| `--url <url>` | `THERMITE_URL` (default `http://127.0.0.1:8800`) | Target Thermite Control base URL. |",
      "| `--token <token>` | `THERMITE_TOKEN` (API) / `THERMITE_JOIN_TOKEN` (`join`) | Scoped `PolicyGrant` Bearer token for Control actions, or one-time join token for `thermite join`. |",
      "| `--json` / `--no-json` | — | Emit pure JSON to stdout for scripts and CI pipelines. |",
      "| `-h`, `--help` | — | Show root, group, or command help (`thermite <command> --help`). |",
      "| `-v`, `--version` | — | Print the installed Thermite version. |",
    ].join("\n"),
    "## Runner join & enrollment CLI",
    "Enroll Linux (`x86_64`/`arm64`) or macOS Apple Silicon compute runners with `thermite join` (when the CLI is installed), [join.sh](/join.sh) (on fresh machines or for in-place upgrades), or `thermite-runner --auto-join` (in container/cloud pods). See [Add a runner](/docs/how-to/add-a-runner/) for a step-by-step walkthrough.",
    "### `thermite join` & `thermite pair`",
    [
      "```sh",
      "# 1. Direct enrollment over LAN, VPN, or HTTPS reverse proxy",
      "thermite join https://control.example.com --token thm_join_example --wall container --name gpu-workstation",
      "",
      "# 2. Keep join tokens out of process argv via THERMITE_JOIN_TOKEN",
      "THERMITE_JOIN_TOKEN=thm_join_example thermite join https://control.example.com --wall container --devices cpu-0,cuda-0",
      "",
      "# 3. NAT / P2P / overlay pairing (or shorthand: thermite pair thm_pair_v1_example)",
      "thermite join --pair thm_pair_v1_example --via auto",
      "",
      "# 4. Explicit Tailscale overlay with 0600 auth-key file and ROCm device plugin",
      "thermite join --pair thm_pair_v1_example --via tailscale --tailscale-auth-key-file /etc/thermite/tailscale.key --device-plugin device-rocm",
      "```",
    ].join("\n"),
    [
      "| Flag / Argument | Type | Env Fallback | Purpose |",
      "| --- | --- | --- | --- |",
      ...joinFlagRows,
    ].join("\n"),
    "### Standalone runner bootstrapper (`join.sh`)",
    "On fresh Linux or macOS machines without `thermite` installed, run [`/join.sh`](/join.sh). It verifies Control reachability (`GET /v1/health`) and token validity (`POST /v1/machines/preflight`) **before** modifying disk or burning the token, installs Node `22.23.4` + the thin runner bundle + `/usr/local/bin/thermite` CLI wrapper, invokes `thermite join`, and installs or restarts `systemd` / `launchd`.",
    [
      "```sh",
      "# Fresh Linux runner (container wall + systemd)",
      "curl -fsSL https://usethermite.com/join.sh | sudo sh -s -- https://control.example.com --token thm_join_example --wall container --name gpu-workstation",
      "",
      "# Fresh macOS Apple Silicon runner (native host wall + launchd)",
      "curl -fsSL https://usethermite.com/join.sh | sh -s -- https://control.example.com --token thm_join_example --wall host --name apple-silicon-mac",
      "",
      "# Fresh machine across NAT with WebRTC P2P pairing",
      "curl -fsSL https://usethermite.com/join.sh | sh -s -- --pair thm_pair_v1_example",
      "",
      "# Upgrade an already-enrolled runner in place (preserves runner.json/runner.nk; no token needed)",
      "curl -fsSL https://usethermite.com/join.sh | sudo sh -s -- --upgrade --version v1.0.0-alpha.5",
      "```",
    ].join("\n"),
    [
      "| Option | Purpose |",
      "| --- | --- |",
      ...JOIN_SH_OPTIONS.map((opt) => `| ${opt.flag} | ${escCell(opt.description)} |`),
    ].join("\n"),
    "### Runner daemon binary (`thermite-runner`)",
    "For containerized or ephemeral cloud runners (such as RunPod pods using `ghcr.io/iammrduncan/thermite`), boot `thermite-runner` directly with `--auto-join` or `THERMITE_CONTROL_URL` + `THERMITE_JOIN_TOKEN`:",
    [
      "| Flag | Environment Variable | Purpose |",
      "| --- | --- | --- |",
      ...THERMITE_RUNNER_OPTIONS.map(
        (opt) => `| ${opt.flag} | ${opt.env} | ${escCell(opt.description)} |`,
      ),
    ].join("\n"),
    "## Ergonomic CLI commands",
    [
      "| Command | Usage | Layer | Purpose |",
      "| --- | --- | --- | --- |",
      ...ERGONOMIC_CLI_COMMANDS.map(
        (row) =>
          `| **\`thermite ${row.command}\`** | \`${escCell(row.usage)}\` | ${resolveCliLayer(row.command)} | ${escCell(row.summary)} |`,
      ),
    ].join("\n"),
    "### Ergonomic command flags",
    "Generated directly from `ERGONOMIC_COMMANDS` in `@thermite/cli`. Run `thermite <command> --help` for full syntax.",
    ["| Command | Accepted Flags |", "| --- | --- |", ...ergonomicFlagRows].join("\n"),
    "## Host wrapper & installer commands",
    "On systemd Linux hosts, [`/setup.sh`](/setup.sh) installs `deploy/thermite` to `/usr/local/bin/thermite`. It implements Compose lifecycle commands (`up`, `down`, `status`, `logs`, `backup`, `restore`, `update`) and the host-only commands below, while passing `init`, `run`, `join`, `pair`, `leave`, `runner`, `detect-devices`, and all API commands through to the host Node CLI (or Control container).",
    [
      "| Command | Usage | Layer | Purpose |",
      "| --- | --- | --- | --- |",
      ...HOST_WRAPPER_COMMANDS.map(
        (row) =>
          `| **\`thermite ${row.command}\`** | \`${escCell(row.usage)}\` | ${row.layer} | ${escCell(row.summary)} |`,
      ),
    ].join("\n"),
    "### Host installer options (`setup.sh`)",
    [
      "| Option | Purpose |",
      "| --- | --- |",
      ...SETUP_SH_OPTIONS.map((opt) => `| ${opt.flag} | ${escCell(opt.description)} |`),
    ].join("\n"),
    "## Dynamic plugin commands",
    "Run `thermite plugin list` or `thermite plugin <group> <action>` (or directly `thermite <group> <action>`) to discover and invoke actions from all enabled bundled and optional plugins via Control's live `/v1/catalog.json` (static snapshot at [API Catalog JSON](/api/catalog.json)).",
  ];
}

const LLMS_SMALL_FULL_DOC_SLUGS = new Set([
  "docs-index",
  "install",
  "first-campaign",
  "architecture",
  "campaign-modes",
]);

/**
 * Strips frontmatter and `<picture>` blocks from staged Markdown for compact AI context.
 * @param {string} raw
 * @returns {string}
 */
function stripForCompactLlms(raw) {
  const withoutFm = raw.replace(FRONTMATTER_RE, "");
  return withoutFm
    .replace(/<picture>[\s\S]*?<\/picture>/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Extracts level-2 headings outside fenced code blocks for compact guide outlines.
 * @param {string} markdown
 * @returns {string[]}
 */
function extractH2Headings(markdown) {
  /** @type {string[]} */
  const headings = [];
  let inFence = false;
  for (const line of markdown.split("\n")) {
    const t = line.trim();
    if (/^(`{3,}|~{3,})/.test(t)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && t.startsWith("## ")) {
      headings.push(t.slice(3).trim());
    }
  }
  return headings;
}

/**
 * Generates a compact `out/llms-small.txt` (< 150 KiB) combining full core onboarding/architecture
 * docs, a complete structured outline of every `/docs/` guide with `.md` links, the Auth/Protocols
 * and CLI guides, and a compact `/api/` action index — while leaving `out/llms-full.txt`,
 * `out/_llms-txt/docs.txt`, and `out/_llms-txt/api.txt` complete.
 * @param {string} repoDir
 * @param {string} outDir
 * @param {ReturnType<typeof buildApiCatalog>} catalog
 */
function writeCompactLlmsSmall(repoDir, outDir, catalog) {
  const manifestPath = resolve(repoDir, "docs/manifest.json");
  const stagedDocsDir = resolve(repoDir, "packages/website/src/content/docs/docs");
  const stagedApiDir = resolve(repoDir, "packages/website/src/content/docs/api");
  const manifest = DocsManifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
  const websiteEntries = manifest.entries
    .filter((e) => e.surfaces.includes("website"))
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999));

  /** @type {string[]} */
  const parts = [
    "<SYSTEM>This is the abridged developer documentation for Thermite, sized for compact context windows. For full text of every guide and API endpoint, fetch https://usethermite.com/llms-full.txt (or /_llms-txt/docs.txt, /_llms-txt/api.txt, /api/openapi.json, /api/catalog.json, or any page URL with .md).</SYSTEM>",
    "# Thermite — Compact Documentation & API Overview",
  ];

  // 1. Full text for foundational onboarding & architecture docs
  for (const entry of websiteEntries) {
    if (!LLMS_SMALL_FULL_DOC_SLUGS.has(entry.slug)) continue;
    const target = resolveWebsiteTarget(entry);
    const stagedFile = resolve(stagedDocsDir, target.fileRel);
    if (!existsSync(stagedFile)) continue;
    const body = stripForCompactLlms(readFileSync(stagedFile, "utf8"));
    const mdUrl = target.urlPath === "/docs/" ? "/docs.md" : `${target.urlPath.slice(0, -1)}.md`;
    parts.push(`# ${entry.title} (${target.urlPath} · ${mdUrl})\n\n${body}`);
  }

  // 2. Structured catalog + H2 outlines for all remaining /docs/ guides
  /** @type {Map<string, string[]>} */
  const catalogLinesBySection = new Map();
  for (const entry of websiteEntries) {
    if (LLMS_SMALL_FULL_DOC_SLUGS.has(entry.slug)) continue;
    const target = resolveWebsiteTarget(entry);
    const stagedFile = resolve(stagedDocsDir, target.fileRel);
    const raw = existsSync(stagedFile) ? stripForCompactLlms(readFileSync(stagedFile, "utf8")) : "";
    const headings = extractH2Headings(raw).slice(0, 8);
    const mdUrl = `${target.urlPath.slice(0, -1)}.md`;
    const desc = entry.description ? ` — ${entry.description}` : "";
    const sectionsNote = headings.length > 0 ? ` Sections: ${headings.join(" · ")}.` : "";
    const line = `- [${entry.title}](https://usethermite.com${target.urlPath}) ([.md](https://usethermite.com${mdUrl}))${desc}${sectionsNote}`;
    const bucket = catalogLinesBySection.get(entry.section) ?? [];
    bucket.push(line);
    catalogLinesBySection.set(entry.section, bucket);
  }
  const guideDirLines = [
    "# Complete Product Documentation Directory (/docs/)",
    "Fetch any guide's `.md` twin or `/_llms-txt/docs.txt` for full step-by-step instructions.",
  ];
  for (const [section, lines] of catalogLinesBySection.entries()) {
    guideDirLines.push(`## ${section}\n\n${lines.join("\n")}`);
  }
  parts.push(guideDirLines.join("\n\n"));

  // 3. Full Auth/Protocols & CLI reference pages
  /** @type {readonly [string, string, string][]} */
  const apiGuidePages = [
    [
      "authentication-and-protocols.md",
      "Authentication & Protocols",
      "/api/authentication-and-protocols/",
    ],
    ["cli.md", "CLI & Host Commands", "/api/cli/"],
  ];
  for (const [rel, heading, url] of apiGuidePages) {
    const file = resolve(stagedApiDir, rel);
    if (!existsSync(file)) continue;
    parts.push(`# ${heading} (${url})\n\n${stripForCompactLlms(readFileSync(file, "utf8"))}`);
  }

  // 4. Compact API action index (Core + Bundled Plugins)
  const apiIndexLines = [
    `# API Action Index (${catalog.summary.totalActions} Default-On Actions — /api/)`,
    "Fetch `/api/<group>/<action>.md` for parameter tables, `curl`/CLI/MCP examples, and response schemas, or `/api/openapi.json` & `/api/catalog.json` for machine-readable specs.",
    ...catalog.actions.map(
      (a) =>
        `- \`${a.name}\` (\`${a.http.method} ${a.http.path}\`, \`${a.capability}\`) — ${a.summary} [spec](https://usethermite.com/api/${actionSlug(a)}.md)`,
    ),
  ];
  parts.push(apiIndexLines.join("\n"));

  // 5. Compact plugin directory index (OSS first, then Pro & Enterprise)
  /** @type {{ plugins: Array<{ name: string; description: string; bundled: boolean; tier?: string; category?: string }> }} */
  const pluginsReg = JSON.parse(readFileSync(resolve(repoDir, "plugins/registry.json"), "utf8"));
  const sortedPlugins = [...pluginsReg.plugins].sort((a, b) => {
    const rank = (/** @type {{ bundled: boolean; tier?: string }} */ item) =>
      item.bundled ? 0 : item.tier === "pro" ? 2 : item.tier === "enterprise" ? 3 : 1;
    return rank(a) - rank(b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  });
  parts.push(
    [
      "# Plugins Catalog (/plugins/)",
      "Full operator plugin docs live at `/plugins/<slug>/` and in `/llms-full.txt`.",
      ...sortedPlugins.map((p) => {
        const tierLabel = p.bundled
          ? "Bundled · Apache 2.0"
          : p.tier === "pro"
            ? "Pro · Self-hosted"
            : p.tier === "enterprise"
              ? "Enterprise · Self-hosted"
              : "Community · OSS";
        return `- [\`${p.name}\`](https://usethermite.com/plugins/${p.name}/) (${tierLabel}) — ${p.description}`;
      }),
    ].join("\n"),
  );

  writeFileSync(resolve(outDir, "llms-small.txt"), `${parts.join("\n\n")}\n`, "utf8");
}

/**
 * Strips leading `# H1` and shifts remaining Markdown headings down by `shift` levels outside fences.
 * @param {string} markdown
 * @param {number} shift
 * @returns {string}
 */
function nestPluginMarkdownForLlms(markdown, shift) {
  const lines = markdown
    .replace(/^\uFEFF/, "")
    .trim()
    .split(/\r?\n/);
  let droppedH1 = false;
  let inFence = false;
  /** @type {string[]} */
  const out = [];
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (!inFence) {
      if (!droppedH1 && /^#\s+/.test(trimmed)) {
        droppedH1 = true;
        continue;
      }
      const heading = /^(#{1,6})(\s+.*)$/.exec(trimmed);
      if (heading?.[1] && heading[2]) {
        const nextLevel = Math.min(6, heading[1].length + shift);
        out.push(`${"#".repeat(nextLevel)}${heading[2]}`);
        continue;
      }
    }
    out.push(line);
  }
  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Appends a complete `## Plugins` section covering all 20 OSS plugins (rendered operator READMEs)
 * and all 6 Pro/Enterprise self-hosted plugins (structured integration specs) into `out/llms-full.txt`.
 * @param {string} repoDir
 * @param {string} outDir
 * @param {StagedPluginsPayload} staged
 */
export function appendPluginsToLlmsFull(repoDir, outDir, staged) {
  const llmsFullPath = resolve(outDir, "llms-full.txt");
  if (!existsSync(llmsFullPath)) {
    throw new Error(`Missing Starlight output ${llmsFullPath}`);
  }
  /** @type {{ plugins: Array<{ name: string; version: string; description: string; license?: string; bundled: boolean; tier?: string; category?: string; provides?: string[]; uiSlots?: string[]; minThermite: string }> }} */
  const registry = JSON.parse(readFileSync(resolve(repoDir, "plugins/registry.json"), "utf8"));
  const sorted = [...registry.plugins].sort((a, b) => {
    const rank = (/** @type {{ bundled: boolean; tier?: string }} */ item) =>
      item.bundled ? 0 : item.tier === "pro" ? 2 : item.tier === "enterprise" ? 3 : 1;
    return rank(a) - rank(b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  });

  /** @type {string[]} */
  const blocks = [
    "## Plugins",
    "Complete operator documentation for all 20 open-source plugins (6 bundled core plugins + 14 optional Community plugins) and structured integration specifications for all 6 self-hosted Pro and Enterprise plugins. Browse the directory at https://usethermite.com/plugins/.",
  ];

  for (const p of sorted) {
    const entry = staged.plugins[p.name];
    const isCommercial = p.tier === "pro" || p.tier === "enterprise";
    const tierLabel = p.bundled
      ? `Bundled · Community (${p.license ?? "Apache-2.0"})`
      : p.tier === "pro"
        ? "Pro · Self-hosted"
        : p.tier === "enterprise"
          ? "Enterprise · Self-hosted"
          : `Optional · Community (${p.license ?? "Apache-2.0"})`;

    /** @type {string[]} */
    const section = [
      `### ${p.name} (${tierLabel})`,
      p.description,
      [
        `- **Page:** https://usethermite.com/plugins/${p.name}/`,
        `- **Category:** ${p.category ?? "general"} · **Version:** ${p.version} · **Min Thermite:** ${p.minThermite}+`,
        p.uiSlots && p.uiSlots.length > 0
          ? `- **UI Slots:** ${p.uiSlots.map((s) => `\`${s}\``).join(", ")}`
          : null,
        p.provides && p.provides.length > 0
          ? `- **Capabilities:** ${p.provides.map((s) => `\`${s}\``).join(", ")}`
          : null,
        isCommercial
          ? `- **Catalog:** https://usethermite.com/plugins/commercial.json · **Plans:** https://usethermite.com/pricing/`
          : p.bundled
            ? "- **Enable / Check:** Bundled enabled by default (`thermite plugins list --json`)"
            : `- **Install:** \`thermite plugins install --source ${p.name}\``,
      ]
        .filter(Boolean)
        .join("\n"),
    ];

    if (entry?.apiActions.length) {
      section.push(
        `#### API Endpoints (${entry.apiActions.length})`,
        entry.apiActions
          .map(
            (a) =>
              `- \`${a.name}\` (\`${a.method} ${a.path}\`) — ${a.summary} (https://usethermite.com${a.url})`,
          )
          .join("\n"),
      );
    }

    if (!isCommercial && entry?.readmeMarkdown) {
      section.push(nestPluginMarkdownForLlms(entry.readmeMarkdown, 2));
    } else if (isCommercial && entry?.commercialSpec) {
      const spec = entry.commercialSpec;
      section.push(
        `**Self-hosted deployment:** ${spec.deployment} Isolated PostgreSQL schema: \`${spec.schemaName}\`.`,
        spec.capabilities.map((c) => `- **${c.area}:** ${c.details}`).join("\n"),
        spec.securityNotes.map((n) => `- ${n}`).join("\n"),
      );
    }

    blocks.push(section.join("\n\n"));
  }

  const existing = readFileSync(llmsFullPath, "utf8").trimEnd();
  writeFileSync(llmsFullPath, `${existing}\n\n${blocks.join("\n\n")}\n`, "utf8");
}

/** @param {{ repoDir?: string; outDir?: string }} [opts] */
export async function buildWebsite(opts = {}) {
  const repo = resolve(opts.repoDir ?? DEFAULT_REPO_ROOT);
  const apiDir = resolve(repo, "packages/website/src/content/docs/api");
  const outDir = resolve(opts.outDir ?? resolve(repo, "out"));

  stageCanonicalDocs(repo, { repoRef: THERMITE_REPO_REF });
  const stagedPlugins = stagePluginDocs(repo, { repoRef: THERMITE_REPO_REF });

  const catalog = buildSanitizedWebsiteCatalog(buildApiCatalog(ALL_WEBSITE_API_ACTIONS));
  const openApiSpec = buildSanitizedWebsiteOpenApi(buildOpenApiSpec(ALL_WEBSITE_API_ACTIONS));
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

  writeCompactLlmsSmall(repo, outDir, catalog);
  appendPluginsToLlmsFull(repo, outDir, stagedPlugins);

  copyDocsAssets(repo, outDir);
  await generateWebsiteOgImages(repo, outDir, catalog);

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
  await buildWebsite();
}
