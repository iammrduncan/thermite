import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ThermiteError } from "@thermite/core/errors";
import type { PluginApi, RouteReq } from "@thermite/core/plugin";
import { checkPolicyAccess } from "@thermite/core/policy";
import { extractNotebookIdFromJupyterPath, parseCookieHeader } from "./jupyter-api.ts";
import type { NotebooksPluginDeps } from "./session-manager.ts";
import type { NotebooksStore } from "./store.ts";

const UI_CLIENT_URL = new URL("../ui/client.mjs", import.meta.url);
const DEFAULT_DIST_DIR = fileURLToPath(new URL("../jupyter-ui/dist", import.meta.url));

const STATIC_MIME: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".eot": "application/vnd.ms-fontobject",
};

const DISABLED_NOTEBOOK7_EXTENSIONS: readonly string[] = [
  "@jupyter-notebook/application-extension:logo",
  "@jupyter-notebook/application-extension:title",
  "@jupyter-notebook/application-extension:top",
  "@jupyter-notebook/application-extension:menus",
  "@jupyter-notebook/application-extension:menu-spacer",
  "@jupyter-notebook/notebook-extension:close-tab",
  "@jupyter-notebook/notebook-extension:kernel-logo",
  "@jupyter-notebook/notebook-extension:open-tree-tab",
  "@jupyter-notebook/terminal-extension:opener",
  "@jupyter-notebook/terminal-extension:redirect",
  "@jupyter-notebook/tree-extension:open-file-browser",
  "@jupyterlab/mainmenu-extension:plugin",
  "@jupyterlab/filebrowser-extension:default-file-browser",
  "@jupyterlab/filebrowser-extension:widget",
  "@jupyterlab/help-extension:resources",
  "@jupyterlab/lsp-extension",
  "@jupyterlab/extensionmanager-extension",
  "@jupyterlab/hub-extension",
  "@jupyterlab/terminal-extension",
];

const XSRF_TOKEN_RE = /^[a-f0-9]{32,128}$/;

export interface JupyterUiManifest {
  readonly schemaVersion: number;
  readonly version: string;
  readonly jupyterlabVersion?: string;
  readonly license?: string;
  readonly staticPrefix: string;
  readonly themesPrefix?: string;
  readonly schemasPrefix?: string;
  readonly entryFiles: Readonly<{
    mainJs: string;
    coreJs?: string;
    themes?: Readonly<{
      light?: string;
      dark?: string;
      darkHighContrast?: string;
    }>;
  }>;
  readonly sha256?: string;
}

export function loadJupyterUiManifest(distDir = DEFAULT_DIST_DIR): JupyterUiManifest | null {
  const manifestPath = join(distDir, "manifest.json");
  if (!existsSync(manifestPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as JupyterUiManifest;
    if (
      parsed &&
      typeof parsed.version === "string" &&
      parsed.entryFiles &&
      typeof parsed.entryFiles.mainJs === "string"
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function escapeJsonForScriptTag(obj: unknown): string {
  return JSON.stringify(obj)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function escapeHtmlAttr(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function safeFileUnder(rootDir: string, relPath: string): string | null {
  if (!relPath || relPath.includes("\0") || relPath.includes("\\")) return null;
  const cleaned = relPath.replace(/^\/+/, "");
  if (cleaned.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    return null;
  }
  const abs = resolve(rootDir, cleaned);
  const rel = relative(rootDir, abs);
  if (rel.startsWith("..") || rel.includes("\0") || resolve(rootDir, rel) !== abs) {
    return null;
  }
  return abs;
}

function sanitizeExportFilename(title: string, notebookId: string): string {
  const cleaned = title
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${cleaned || notebookId}.ipynb`;
}

function parseVersionTuple(version: string): [number, number, number] {
  const parts = version.split(".").map((p) => Number.parseInt(p, 10));
  return [
    Number.isFinite(parts[0]) ? (parts[0] ?? 7) : 7,
    Number.isFinite(parts[1]) ? (parts[1] ?? 6) : 6,
    Number.isFinite(parts[2]) ? (parts[2] ?? 6) : 6,
  ];
}

export function buildNotebook7Html(
  opts: Readonly<{
    treePath: string;
    title: string;
    theme: "light" | "dark";
    readOnly: boolean;
    wsUrl: string;
    manifest: JupyterUiManifest | null;
  }>,
): string {
  const jupyterTheme = opts.theme === "dark" ? "JupyterLab Dark" : "JupyterLab Light";
  const version = opts.manifest?.version ?? "7.6.6";
  const pageConfig = {
    appName: "Thermite Notebooks",
    appNamespace: "notebook",
    appVersion: version,
    notebookVersion: parseVersionTuple(version),
    notebookPage: "notebooks",
    mode: "single-document",
    baseUrl: "/v1/plugins/notebooks/jupyter-api/",
    wsUrl: opts.wsUrl,
    appUrl: "lab",
    fullStaticUrl: "/v1/plugins/notebooks/jupyter-ui/static",
    staticUrl: "/v1/plugins/notebooks/jupyter-ui/static",
    fullLabextensionsUrl: "/v1/plugins/notebooks/jupyter-ui/static",
    federated_extensions: [],
    themesUrl: "lab/api/themes",
    fullThemesUrl: "/v1/plugins/notebooks/jupyter-api/lab/api/themes",
    settingsUrl: "lab/api/settings",
    fullSettingsUrl: "/v1/plugins/notebooks/jupyter-api/lab/api/settings",
    translationsApiUrl: "lab/api/translations",
    licensesUrl: "lab/api/licenses",
    workspacesApiUrl: "lab/api/workspaces",
    treePath: opts.treePath,
    theme: jupyterTheme,
    readOnly: opts.readOnly,
    terminalsAvailable: false,
    buildAvailable: false,
    buildCheck: false,
    quitButton: false,
    exposeAppInBrowser: false,
    disabledExtensions: [...DISABLED_NOTEBOOK7_EXTENSIONS],
  };

  const configJson = escapeJsonForScriptTag(pageConfig);
  const safeTitle = escapeHtmlAttr(opts.title);

  if (opts.manifest) {
    const mainJsRel = opts.manifest.entryFiles.mainJs.replace(/^\/+/, "");
    const mainJsSrc = `/v1/plugins/notebooks/jupyter-ui/${mainJsRel}`;
    return [
      "<!doctype html>",
      '<html lang="en">',
      "  <head>",
      '    <meta charset="utf-8" />',
      '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
      '    <link rel="icon" href="data:," />',
      `    <title>${safeTitle} — Thermite Notebooks</title>`,
      `    <script id="jupyter-config-data" type="application/json">${configJson}</script>`,
      `    <script defer src="${escapeHtmlAttr(mainJsSrc)}"></script>`,
      "  </head>",
      '  <body class="jp-ThemedContainer" data-notebook="notebooks">',
      "    <noscript>Thermite Notebooks requires JavaScript.</noscript>",
      "  </body>",
      "</html>",
      "",
    ].join("\n");
  }

  // Offline / test fallback when jupyter-ui/dist/manifest.json has not been extracted.
  return [
    "<!doctype html>",
    '<html lang="en">',
    "  <head>",
    '    <meta charset="utf-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    `    <title>${safeTitle} — Thermite Notebooks</title>`,
    `    <script id="jupyter-config-data" type="application/json">${configJson}</script>`,
    "  </head>",
    '  <body class="jp-ThemedContainer" data-notebook="notebooks" data-thermite-offline-fallback="true">',
    `    <main data-notebook-path="${escapeHtmlAttr(opts.treePath)}">`,
    "      <p>Jupyter Notebook 7 static bundle is not installed. Run <code>npm run build:notebooks-ui</code>.</p>",
    "    </main>",
    "  </body>",
    "</html>",
    "",
  ].join("\n");
}

function resolveWsUrl(req: RouteReq): string {
  const host = req.headers.host?.trim();
  if (!host) return "";
  const isHttps = req.headers["x-forwarded-proto"] === "https";
  return `${isHttps ? "wss" : "ws"}://${host}/v1/plugins/notebooks/jupyter-api/`;
}

export function registerNotebookUiRoutes(
  t: PluginApi,
  store: NotebooksStore,
  deps: NotebooksPluginDeps = {},
  opts?: Readonly<{ distDir?: string }>,
): void {
  const now = deps.now ?? Date.now;
  const distDir = opts?.distDir ?? DEFAULT_DIST_DIR;
  const staticDir = join(distDir, "static");

  // --- Thin Magnesium Outer Shell ESM UI (`/v1/plugins/notebooks/ui.js`) ---
  let cachedUiJs: string | null = null;
  t.route(
    "GET",
    "/ui.js",
    async () => {
      if (cachedUiJs === null) {
        try {
          cachedUiJs = await readFile(UI_CLIENT_URL, "utf8");
        } catch {
          return {
            status: 200,
            headers: {
              "content-type": "text/javascript; charset=utf-8",
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            },
            body: "// Thermite notebooks UI module pending build.\nexport {};\n",
          };
        }
      }
      return {
        status: 200,
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
        body: cachedUiJs,
      };
    },
    { auth: "public" },
  );

  // --- Pinned Jupyter Notebook 7 Static Assets (`/v1/plugins/notebooks/jupyter-ui/static/*path`) ---
  t.route(
    "GET",
    "/jupyter-ui/static/*path",
    async (req) => {
      const rel = req.params?.path ?? "";
      const filePath = safeFileUnder(staticDir, rel);
      if (!filePath || !existsSync(filePath)) {
        throw new ThermiteError("NOT_FOUND", "Notebook static asset not found.");
      }
      const bytes = await readFile(filePath);
      const mime = STATIC_MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream";
      return {
        status: 200,
        headers: {
          "content-type": mime,
          "cache-control": "public, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
          "content-security-policy": "frame-ancestors 'self'",
        },
        body: new Uint8Array(bytes),
      };
    },
    { auth: "public" },
  );

  // --- Embedded Single-Document Jupyter Notebook 7 HTML Host ---
  // Mounted canonically under /jupyter-api/notebooks/*path (so Notebook 7's Router strips
  // baseUrl="/v1/plugins/notebooks/jupyter-api/" cleanly to "/notebooks/<id>.ipynb") and aliased
  // at /jupyter-ui/notebooks/*path for direct links.
  const handleNotebookHtml = async (req: RouteReq) => {
    const grant = req.grant;
    if (!grant) {
      throw new ThermiteError("UNAUTHORIZED", "Authentication required.");
    }
    const rawPath = (req.params?.path ?? "").replace(/^\/+/, "");
    const nbId = extractNotebookIdFromJupyterPath(rawPath);
    let title = nbId || "Notebook";
    let treePath = rawPath || `${nbId}.ipynb`;

    const existing = nbId ? await store.getRawSummaryUnscoped(nbId) : null;
    if (existing) {
      const verified = await store.get(grant, nbId);
      title = verified.title;
      treePath = `${verified.id}.ipynb`;
    } else if (!treePath.endsWith(".ipynb")) {
      treePath = `${treePath}.ipynb`;
    }

    const canWrite = checkPolicyAccess(grant, "notebooks:write", now(), {
      installedPluginPrefixes: ["notebooks"],
    }).ok;
    const themeParam = req.query.theme?.toLowerCase();
    const theme: "light" | "dark" = themeParam === "dark" ? "dark" : "light";

    const cookies = parseCookieHeader(req.headers.cookie);
    const existingXsrf = cookies._xsrf;
    const xsrfToken =
      existingXsrf && XSRF_TOKEN_RE.test(existingXsrf)
        ? existingXsrf
        : randomBytes(24).toString("hex");
    const isHttps = req.headers["x-forwarded-proto"] === "https";
    const setCookie = `_xsrf=${xsrfToken}; Path=/v1/plugins/notebooks; SameSite=Lax${isHttps ? "; Secure" : ""}`;

    const manifest = loadJupyterUiManifest(distDir);
    const html = buildNotebook7Html({
      treePath,
      title,
      theme,
      readOnly: !canWrite,
      wsUrl: resolveWsUrl(req),
      manifest,
    });

    return {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "frame-ancestors 'self'; object-src 'none'; base-uri 'self'",
        "set-cookie": setCookie,
      },
      body: html,
    };
  };

  t.route("GET", "/jupyter-api/notebooks/*path", handleNotebookHtml, {
    auth: { capability: "notebooks:read" },
    deferScopeToHandler: true,
  });
  t.route("GET", "/jupyter-ui/notebooks/*path", handleNotebookHtml, {
    auth: { capability: "notebooks:read" },
    deferScopeToHandler: true,
  });

  // --- Lossless .ipynb Export (`GET /v1/plugins/notebooks/items/:notebookId/export.ipynb`) ---
  t.route(
    "GET",
    "/items/:notebookId/export.ipynb",
    async (req) => {
      const grant = req.grant;
      if (!grant) {
        throw new ThermiteError("UNAUTHORIZED", "Authentication required.");
      }
      const nbId = req.params?.notebookId ?? "";
      const nb = await store.get(grant, nbId);
      const filename = sanitizeExportFilename(nb.title, nb.id);
      return {
        status: 200,
        headers: {
          "content-type": "application/x-ipynb+json; charset=utf-8",
          "content-disposition": `attachment; filename="${filename}"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
        body: `${JSON.stringify(nb.doc, null, 1)}\n`,
      };
    },
    { auth: { capability: "notebooks:read" }, deferScopeToHandler: true },
  );

  // --- Content-Addressed Output Blob Delivery (`GET /v1/plugins/notebooks/blobs/:sha256`) ---
  t.route(
    "GET",
    "/blobs/:sha256",
    async (req) => {
      const grant = req.grant;
      if (!grant) {
        throw new ThermiteError("UNAUTHORIZED", "Authentication required.");
      }
      const sha256 = req.params?.sha256 ?? "";
      const blob = await store.getBlob(grant, sha256);
      return {
        status: 200,
        headers: {
          "content-type": blob.mime,
          "content-security-policy": "default-src 'none'",
          "x-content-type-options": "nosniff",
          "cache-control": "private, max-age=31536000, immutable",
        },
        body: new Uint8Array(blob.data),
      };
    },
    { auth: { capability: "notebooks:read" }, deferScopeToHandler: true },
  );
}
