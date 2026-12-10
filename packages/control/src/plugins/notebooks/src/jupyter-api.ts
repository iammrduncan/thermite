import { timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ThermiteError } from "@thermite/core/errors";
import type { MachineState } from "@thermite/core/machine";
import type { PluginApi, RouteReq, RouteRes } from "@thermite/core/plugin";
import { checkPolicyAccess, type PolicyGrant } from "@thermite/core/policy";
import { buildStarterNotebook } from "./nbformat.ts";
import type {
  NotebookSessionManager,
  NotebooksPluginDeps,
  SessionSummaryView,
} from "./session-manager.ts";
import type { NotebookRecord, NotebookSummary, NotebooksStore } from "./store.ts";

const JUPYTER_DIST_DIR = fileURLToPath(new URL("../jupyter-ui/dist", import.meta.url));
const JUPYTER_THEMES_DIR = join(JUPYTER_DIST_DIR, "themes");
const JUPYTER_SCHEMAS_DIR = join(JUPYTER_DIST_DIR, "schemas");
const JUPYTER_LICENSES_FILE = join(JUPYTER_DIST_DIR, "static", "third-party-licenses.json");

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".eot": "application/vnd.ms-fontobject",
};

interface SynthesizedKernelSpec {
  readonly name: string;
  readonly displayName: string;
  readonly machineId?: string;
  readonly deviceIds?: readonly string[];
  readonly gpuMilliShare?: number;
  readonly wallPlugin?: string;
}

interface SchemaCatalogEntry {
  readonly id: string;
  readonly schema: Record<string, unknown>;
  readonly version: string;
}

let cachedSchemas: Map<string, SchemaCatalogEntry> | null = null;

function loadSchemaCatalog(): ReadonlyMap<string, SchemaCatalogEntry> {
  if (cachedSchemas) return cachedSchemas;
  const map = new Map<string, SchemaCatalogEntry>();
  if (existsSync(JUPYTER_SCHEMAS_DIR)) {
    for (const scopeDir of readdirSync(JUPYTER_SCHEMAS_DIR, { withFileTypes: true })) {
      if (!scopeDir.isDirectory()) continue;
      const scopePath = join(JUPYTER_SCHEMAS_DIR, scopeDir.name);
      for (const pkgDir of readdirSync(scopePath, { withFileTypes: true })) {
        if (!pkgDir.isDirectory()) continue;
        const pkgPath = join(scopePath, pkgDir.name);
        let version = "4.6.7";
        const pkgOrig = join(pkgPath, "package.json.orig");
        if (existsSync(pkgOrig)) {
          try {
            const parsed = JSON.parse(readFileSync(pkgOrig, "utf8")) as { version?: string };
            if (typeof parsed.version === "string" && parsed.version) version = parsed.version;
          } catch {
            // Keep fallback version.
          }
        }
        for (const file of readdirSync(pkgPath, { withFileTypes: true })) {
          if (!file.isFile() || !file.name.endsWith(".json")) continue;
          const pluginKey = `${scopeDir.name}/${pkgDir.name}:${file.name.slice(0, -5)}`;
          try {
            const schema = JSON.parse(readFileSync(join(pkgPath, file.name), "utf8")) as Record<
              string,
              unknown
            >;
            // Upstream JupyterLab 4.6.7's shortcuts-extension subscribes to pluginChanged before
            // finishing its own load; omitting jupyter.lab.transform on docmanager-extension lets
            // SettingRegistry._preload() populate it before activation, preventing a race TypeError.
            if (pluginKey === "@jupyterlab/docmanager-extension:plugin") {
              delete schema["jupyter.lab.transform"];
            }
            map.set(pluginKey, { id: pluginKey, schema, version });
          } catch {
            // Skip malformed schema file.
          }
        }
      }
    }
  }
  if (!map.has("@jupyterlab/apputils-extension:themes")) {
    map.set("@jupyterlab/apputils-extension:themes", {
      id: "@jupyterlab/apputils-extension:themes",
      schema: {
        title: "Theme",
        type: "object",
        properties: { theme: { type: "string", default: "JupyterLab Light" } },
      },
      version: "4.6.7",
    });
  }
  if (!map.has("@jupyter-notebook/application-extension:top")) {
    map.set("@jupyter-notebook/application-extension:top", {
      id: "@jupyter-notebook/application-extension:top",
      schema: {
        title: "Jupyter Notebook Top Area",
        type: "object",
        properties: { visible: { type: "string", default: "no" } },
      },
      version: "7.6.6",
    });
  }
  cachedSchemas = map;
  return map;
}

export function parseCookieHeader(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length || ab.length === 0) return false;
  return timingSafeEqual(ab, bb);
}

function assertSameOriginIfPresent(req: RouteReq): void {
  const origin = req.headers.origin?.trim();
  if (!origin) return;
  const host = req.headers.host?.trim();
  if (!host) {
    throw new ThermiteError("FORBIDDEN", "Missing Host header for Origin check.");
  }
  let originHost = "";
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    throw new ThermiteError("FORBIDDEN", "Invalid Origin header.");
  }
  if (originHost !== host.toLowerCase()) {
    throw new ThermiteError("FORBIDDEN", "Cross-origin Jupyter API mutation denied.");
  }
}

function assertJupyterXsrfAndOrigin(req: RouteReq): void {
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;

  assertSameOriginIfPresent(req);

  // Rely strictly on the verified authentication method from Control's auth layer
  // (never raw ?token= or Authorization headers, which cookie-authenticated requests may attach).
  const isBearerOrToken = req.auth?.authMethod === "bearer";
  const isLoopback = req.auth?.authMethod === "loopback" && !req.headers.cookie;
  if (isBearerOrToken || isLoopback) {
    return;
  }

  // Cookie-authenticated browser mutations MUST pass matching _xsrf cookie + X-XSRFToken header.
  const cookies = parseCookieHeader(req.headers.cookie);
  const cookieXsrf = cookies._xsrf ?? "";
  const headerXsrf = req.headers["x-xsrftoken"]?.trim() || req.query._xsrf?.trim() || "";
  if (!cookieXsrf || !headerXsrf || !safeEqual(cookieXsrf, headerXsrf)) {
    throw new ThermiteError("FORBIDDEN", "Missing or invalid X-XSRFToken.");
  }
}

function requireGrant(req: RouteReq): PolicyGrant {
  if (!req.grant) {
    throw new ThermiteError("UNAUTHORIZED", "Authentication required.");
  }
  return req.grant;
}

function canWriteGrant(grant: PolicyGrant, nowMs: number): boolean {
  return checkPolicyAccess(grant, "notebooks:write", nowMs, {
    installedPluginPrefixes: ["notebooks"],
  }).ok;
}

function canExecuteGrant(grant: PolicyGrant, nowMs: number): boolean {
  return checkPolicyAccess(grant, "notebooks:execute", nowMs, {
    installedPluginPrefixes: ["notebooks"],
  }).ok;
}

function sanitizeSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replaceAll(":", "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function isCpuDevice(d: Readonly<{ id: string; kind?: string }>): boolean {
  const kind = (d.kind ?? "").toLowerCase();
  return kind === "cpu" || d.id.toLowerCase().startsWith("cpu");
}

export function synthesizeKernelSpecs(
  machines: Readonly<Record<string, MachineState>> | undefined,
  machineNames?: Readonly<Record<string, string>>,
): readonly SynthesizedKernelSpec[] {
  const specs: SynthesizedKernelSpec[] = [];
  if (machines) {
    const eligible = Object.values(machines)
      .filter(
        (m) =>
          m.status === "online" &&
          m.wallPassed &&
          !m.degraded &&
          m.runtimeCapabilities?.notebooksSupported === true,
      )
      .sort((a, b) => {
        const aHasGpu = a.devices.some((d) => !isCpuDevice(d)) ? 0 : 1;
        const bHasGpu = b.devices.some((d) => !isCpuDevice(d)) ? 0 : 1;
        if (aHasGpu !== bHasGpu) return aHasGpu - bHasGpu;
        const aLabel = machineNames?.[a.machineId]?.trim() || a.machineId;
        const bLabel = machineNames?.[b.machineId]?.trim() || b.machineId;
        return aLabel.localeCompare(bLabel) || a.machineId.localeCompare(b.machineId);
      });

    for (const m of eligible) {
      const machineLabel = machineNames?.[m.machineId]?.trim() || m.machineId;
      const machineSlug = sanitizeSlug(m.machineId);
      const devs = m.devices.length > 0 ? m.devices : [{ id: "cpu:0", kind: "cpu", name: "CPU" }];
      const gpuDevs = devs.filter((d) => !isCpuDevice(d));
      const cpuDevs = devs.filter((d) => isCpuDevice(d));

      if (gpuDevs.length > 1) {
        const gpuLabel = gpuDevs[0]?.name || "GPU";
        specs.push({
          name: `thermite-${machineSlug}-all-gpus`,
          displayName: `Thermite · ${machineLabel} · All GPUs (${gpuDevs.length}x ${gpuLabel})`,
          machineId: m.machineId,
          deviceIds: gpuDevs.map((d) => d.id),
          gpuMilliShare: gpuDevs.length * 1000,
          wallPlugin: m.wallPlugin,
        });
      }

      for (const d of [...gpuDevs, ...cpuDevs]) {
        const isCpu = isCpuDevice(d);
        const milliShare = isCpu ? 0 : 1000;
        const devSlug = sanitizeSlug(d.id);
        const name = `thermite-${machineSlug}-${devSlug}`;
        const label = d.name || d.id;
        const shareText = isCpu ? "CPU" : "1.0 GPU";
        specs.push({
          name,
          displayName: `Thermite · ${machineLabel} · ${label} (${d.id} · ${shareText})`,
          machineId: m.machineId,
          deviceIds: [d.id],
          gpuMilliShare: milliShare,
          wallPlugin: m.wallPlugin,
        });
      }
    }
  }

  if (specs.length === 0) {
    specs.push({
      name: "python3",
      displayName: "Python 3 (Thermite Preview)",
    });
  }
  return specs;
}

function mapKernelModel(s: SessionSummaryView) {
  const execState =
    s.state === "busy" || s.state === "starting" || s.state === "restarting"
      ? s.state
      : s.state === "idle"
        ? "idle"
        : "dead";
  return {
    id: s.sessionId,
    name: s.kernelSpec || "python3",
    last_activity: s.lastActivityAt,
    execution_state: execState,
    connections: s.connections,
  };
}

function mapSessionModel(s: SessionSummaryView) {
  const path = s.notebookId ? `${s.notebookId}.ipynb` : `${s.sessionId}.ipynb`;
  return {
    id: s.sessionId,
    path,
    name: path,
    type: "notebook",
    kernel: mapKernelModel(s),
    notebook: { path, name: path },
  };
}

function mapNotebookSummaryToContentModel(nb: NotebookSummary, writable: boolean) {
  const filename = `${nb.id}.ipynb`;
  return {
    name: filename,
    path: filename,
    last_modified: nb.updatedAt,
    created: nb.createdAt,
    content: null,
    format: null,
    mimetype: null,
    size: null,
    writable,
    type: "notebook",
  };
}

function matchSynthesizedKernelSpec(
  specs: readonly SynthesizedKernelSpec[],
  machineId: string | undefined,
  deviceIds: readonly string[] | undefined,
  preferredName?: string,
): SynthesizedKernelSpec | undefined {
  if (preferredName) {
    const byName = specs.find((sp) => sp.name === preferredName);
    if (byName) return byName;
  }
  if (!machineId) return specs[0];
  const reqDevs = (deviceIds ?? []).filter(Boolean);
  if (reqDevs.length > 0) {
    const reqKey = [...reqDevs].sort().join(",");
    const exact = specs.find(
      (sp) =>
        sp.machineId === machineId && sp.deviceIds && [...sp.deviceIds].sort().join(",") === reqKey,
    );
    if (exact) return exact;
    if (reqDevs.length === 1) {
      const single = specs.find(
        (sp) =>
          sp.machineId === machineId &&
          sp.deviceIds?.length === 1 &&
          sp.deviceIds[0] === reqDevs[0],
      );
      if (single) return single;
    }
  }
  return specs.find((sp) => sp.machineId === machineId) ?? specs[0];
}

function mapNotebookRecordToContentModel(
  nb: NotebookRecord,
  writable: boolean,
  includeContent: boolean,
  resolvedSpec?: SynthesizedKernelSpec,
) {
  const filename = `${nb.id}.ipynb`;
  let doc = nb.doc;
  if (includeContent && resolvedSpec) {
    const meta = asObj(nb.doc.metadata);
    const ks = asObj(meta.kernelspec);
    const curName = typeof ks.name === "string" ? ks.name.trim() : "";
    if (!curName || curName === "python3") {
      doc = {
        ...nb.doc,
        metadata: {
          ...meta,
          kernelspec: {
            name: resolvedSpec.name,
            display_name: resolvedSpec.displayName,
            language: "python",
          },
        },
      };
    }
  }
  const serialized = includeContent ? JSON.stringify(doc) : "";
  return {
    name: filename,
    path: filename,
    last_modified: nb.updatedAt,
    created: nb.createdAt,
    content: includeContent ? doc : null,
    format: includeContent ? "json" : null,
    mimetype: null,
    size: includeContent ? Buffer.byteLength(serialized, "utf8") : null,
    writable,
    type: "notebook",
  };
}

export function extractNotebookIdFromJupyterPath(rawPath: string): string {
  const trimmed = rawPath.replace(/^\/+|\/+$/g, "");
  const withoutCheckpoints = trimmed.replace(/\/checkpoints(?:\/[^/]+)?$/, "");
  const base = withoutCheckpoints.split("/").pop() ?? withoutCheckpoints;
  return base.endsWith(".ipynb") ? base.slice(0, -6) : base;
}

function safeStaticFileInDir(rootDir: string, relPath: string): string | null {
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

function asObj(raw: unknown): Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function registerJupyterApiRoutes(
  t: PluginApi,
  store: NotebooksStore,
  sessions: NotebookSessionManager,
  deps: NotebooksPluginDeps = {},
): void {
  const now = deps.now ?? Date.now;
  const startedAtIso = new Date(now()).toISOString();

  // --- Root / Status / Me ---
  t.route(
    "GET",
    "/jupyter-api/api",
    async () => ({
      status: 200,
      headers: { "cache-control": "no-store" },
      body: { version: "2.14.0" },
    }),
    { auth: { capability: "notebooks:read" }, acceptJupyterToken: true, deferScopeToHandler: true },
  );

  t.route(
    "GET",
    "/jupyter-api/api/status",
    async (req) => {
      const grant = requireGrant(req);
      const active = await sessions.listSessions(grant, { activeOnly: true });
      let connections = 0;
      let lastActivity = startedAtIso;
      for (const s of active) {
        connections += s.connections;
        if (s.lastActivityAt > lastActivity) lastActivity = s.lastActivityAt;
      }
      return {
        status: 200,
        headers: { "cache-control": "no-store" },
        body: {
          started: startedAtIso,
          last_activity: lastActivity,
          connections,
          kernels: active.length,
        },
      };
    },
    { auth: { capability: "notebooks:read" }, acceptJupyterToken: true, deferScopeToHandler: true },
  );

  t.route(
    "GET",
    "/jupyter-api/api/me",
    async (req) => {
      const grant = requireGrant(req);
      const principalId = req.auth?.principalId ?? "thermite";
      const canWrite = canWriteGrant(grant, now());
      const canExec = canExecuteGrant(grant, now());
      const initials = principalId.slice(0, 2).toUpperCase();
      return {
        status: 200,
        headers: { "cache-control": "no-store" },
        body: {
          identity: {
            username: principalId,
            name: principalId,
            display_name: principalId,
            initials,
            color: null,
          },
          permissions: {
            contents: canWrite ? ["read", "write"] : ["read"],
            kernels: canExec ? ["read", "write", "execute"] : ["read"],
            sessions: canExec ? ["read", "write"] : ["read"],
            kernelspecs: ["read"],
          },
        },
      };
    },
    { auth: { capability: "notebooks:read" }, acceptJupyterToken: true, deferScopeToHandler: true },
  );

  // --- KernelSpecs (synthesized per eligible enrolled Thermite machine › device) ---
  t.route(
    "GET",
    "/jupyter-api/api/kernelspecs",
    async () => {
      const machineNames = await Promise.resolve(deps.getMachineNames?.()).catch(() => undefined);
      const specs = synthesizeKernelSpecs(deps.getState?.()?.machines, machineNames);
      const kernelspecs: Record<string, unknown> = {};
      for (const sp of specs) {
        kernelspecs[sp.name] = {
          name: sp.name,
          spec: {
            argv: ["python3", "-m", "ipykernel_launcher", "-f", "{connection_file}"],
            display_name: sp.displayName,
            language: "python",
            interrupt_mode: "signal",
            env: {},
            metadata: sp.machineId
              ? {
                  thermite: {
                    machineId: sp.machineId,
                    deviceIds: sp.deviceIds ?? [],
                    gpuMilliShare: sp.gpuMilliShare ?? 0,
                    ...(sp.wallPlugin ? { wallPlugin: sp.wallPlugin } : {}),
                  },
                }
              : {},
          },
          resources: {},
        };
      }
      return {
        status: 200,
        headers: { "cache-control": "no-store" },
        body: {
          default: specs[0]?.name ?? "python3",
          kernelspecs,
        },
      };
    },
    { auth: { capability: "notebooks:read" }, acceptJupyterToken: true, deferScopeToHandler: true },
  );

  // --- Contents API ---
  const handleGetContents = async (req: RouteReq, rawPath: string): Promise<RouteRes> => {
    const grant = requireGrant(req);
    const writable = canWriteGrant(grant, now());
    const cleaned = rawPath.replace(/^\/+|\/+$/g, "");

    if (!cleaned) {
      const list = await store.list(grant);
      const includeContent = req.query.content !== "0";
      return {
        status: 200,
        headers: { "cache-control": "no-store" },
        body: {
          name: "",
          path: "",
          last_modified: list[0]?.updatedAt ?? startedAtIso,
          created: startedAtIso,
          content: includeContent
            ? list.map((nb) => mapNotebookSummaryToContentModel(nb, writable))
            : null,
          format: includeContent ? "json" : null,
          mimetype: null,
          size: null,
          writable,
          type: "directory",
        },
      };
    }

    if (cleaned.endsWith("/checkpoints")) {
      const nbId = extractNotebookIdFromJupyterPath(cleaned);
      const nb = await store.get(grant, nbId);
      const revs = await store.listRevisions(nb.id);
      return {
        status: 200,
        headers: { "cache-control": "no-store" },
        body: revs.slice(0, 5).map((r) => ({
          id: `r${r.revision}`,
          last_modified: r.savedAt,
        })),
      };
    }

    const nbId = extractNotebookIdFromJupyterPath(cleaned);
    const nb = await store.get(grant, nbId);
    const includeContent = req.query.content !== "0";
    let resolvedSpec: SynthesizedKernelSpec | undefined;
    if (includeContent) {
      const machineNames = await Promise.resolve(deps.getMachineNames?.()).catch(() => undefined);
      const specs = synthesizeKernelSpecs(deps.getState?.()?.machines, machineNames);
      const active = sessions.findActiveSessionForNotebook(nb.id);
      resolvedSpec = matchSynthesizedKernelSpec(
        specs,
        active?.machineId ?? nb.defaultTarget?.machineId,
        active?.deviceIds ?? nb.defaultTarget?.deviceIds,
        active?.kernelSpec ?? nb.defaultTarget?.kernelSpec,
      );
    }
    return {
      status: 200,
      headers: { "cache-control": "no-store" },
      body: mapNotebookRecordToContentModel(nb, writable, includeContent, resolvedSpec),
    };
  };

  t.route("GET", "/jupyter-api/api/contents", (req) => handleGetContents(req, ""), {
    auth: { capability: "notebooks:read" },
    acceptJupyterToken: true,
    deferScopeToHandler: true,
  });
  t.route(
    "GET",
    "/jupyter-api/api/contents/*path",
    (req) => handleGetContents(req, req.params?.path ?? ""),
    { auth: { capability: "notebooks:read" }, acceptJupyterToken: true, deferScopeToHandler: true },
  );

  const handlePostContents = async (req: RouteReq, rawPath: string): Promise<RouteRes> => {
    assertJupyterXsrfAndOrigin(req);
    const grant = requireGrant(req);
    const principalId = req.auth?.principalId ?? "thermite";
    const cleaned = rawPath.replace(/^\/+|\/+$/g, "");

    if (cleaned.endsWith("/checkpoints")) {
      const nbId = extractNotebookIdFromJupyterPath(cleaned);
      const nb = await store.get(grant, nbId);
      return {
        status: 201,
        headers: { "cache-control": "no-store" },
        body: { id: `r${nb.revision}`, last_modified: nb.updatedAt },
      };
    }

    const body = asObj(req.body);
    const copyFrom = typeof body.copy_from === "string" ? body.copy_from.trim() : "";
    let doc: unknown;
    let title = "Untitled Notebook";
    if (copyFrom) {
      const srcId = extractNotebookIdFromJupyterPath(copyFrom);
      const src = await store.get(grant, srcId);
      doc = src.doc;
      title = `${src.title} Copy`;
    } else {
      doc = buildStarterNotebook("blank", { title });
    }
    const created = await store.create(grant, principalId, { title, doc });
    return {
      status: 201,
      headers: { "cache-control": "no-store" },
      body: mapNotebookRecordToContentModel(created, true, false),
    };
  };

  t.route("POST", "/jupyter-api/api/contents", (req) => handlePostContents(req, ""), {
    auth: { capability: "notebooks:write" },
    acceptJupyterToken: true,
    deferScopeToHandler: true,
  });
  t.route(
    "POST",
    "/jupyter-api/api/contents/*path",
    (req) => handlePostContents(req, req.params?.path ?? ""),
    {
      auth: { capability: "notebooks:write" },
      acceptJupyterToken: true,
      deferScopeToHandler: true,
    },
  );

  t.route(
    "PUT",
    "/jupyter-api/api/contents/*path",
    async (req) => {
      assertJupyterXsrfAndOrigin(req);
      const grant = requireGrant(req);
      const principalId = req.auth?.principalId ?? "thermite";
      const nbId = extractNotebookIdFromJupyterPath(req.params?.path ?? "");
      const body = asObj(req.body);
      const docContent = body.content;

      const existing = await store.getRawSummaryUnscoped(nbId);
      if (existing) {
        const saved = await store.save(grant, principalId, {
          notebookId: nbId,
          ...(docContent !== undefined ? { doc: docContent } : {}),
        });
        return {
          status: 200,
          headers: { "cache-control": "no-store" },
          body: mapNotebookRecordToContentModel(saved, true, false),
        };
      }

      const created = await store.create(grant, principalId, {
        id: nbId,
        title: nbId,
        ...(docContent !== undefined ? { doc: docContent } : {}),
      });
      return {
        status: 201,
        headers: { "cache-control": "no-store" },
        body: mapNotebookRecordToContentModel(created, true, false),
      };
    },
    {
      auth: { capability: "notebooks:write" },
      acceptJupyterToken: true,
      deferScopeToHandler: true,
    },
  );

  t.route(
    "PATCH",
    "/jupyter-api/api/contents/*path",
    async (req) => {
      assertJupyterXsrfAndOrigin(req);
      const grant = requireGrant(req);
      const principalId = req.auth?.principalId ?? "thermite";
      const nbId = extractNotebookIdFromJupyterPath(req.params?.path ?? "");
      const body = asObj(req.body);
      const newPath = typeof body.path === "string" ? body.path.trim() : "";
      const nextTitle = newPath ? extractNotebookIdFromJupyterPath(newPath) : undefined;
      const saved = await store.save(grant, principalId, {
        notebookId: nbId,
        ...(nextTitle ? { title: nextTitle } : {}),
      });
      return {
        status: 200,
        headers: { "cache-control": "no-store" },
        body: mapNotebookRecordToContentModel(saved, true, false),
      };
    },
    {
      auth: { capability: "notebooks:write" },
      acceptJupyterToken: true,
      deferScopeToHandler: true,
    },
  );

  t.route(
    "DELETE",
    "/jupyter-api/api/contents/*path",
    async (req) => {
      assertJupyterXsrfAndOrigin(req);
      const grant = requireGrant(req);
      const cleaned = (req.params?.path ?? "").replace(/^\/+|\/+$/g, "");
      if (cleaned.includes("/checkpoints/")) {
        return { status: 204, body: "" };
      }
      const nbId = extractNotebookIdFromJupyterPath(cleaned);
      // Enforce existence and PolicyScope before checking whether a live kernel is attached.
      await store.get(grant, nbId);
      const active = sessions.findActiveSessionForNotebook(nbId);
      if (active) {
        if (!canExecuteGrant(grant, now())) {
          throw new ThermiteError(
            "FORBIDDEN",
            'Deleting a notebook with an active kernel requires "notebooks:execute" capability.',
          );
        }
        await sessions.stopKernel(grant, active.sessionId, "notebook_deleted");
      }
      const deleted = await store.delete(grant, nbId);
      await sessions.queueWorkspaceCleanupOnDelete(
        deleted.notebookId,
        deleted.workspaceVolume,
        active?.machineId ?? deleted.machineId,
      );
      return { status: 204, body: "" };
    },
    {
      auth: { capability: "notebooks:write" },
      acceptJupyterToken: true,
      deferScopeToHandler: true,
    },
  );

  // --- Helper: resolve target machine/device from a Jupyter kernelspec name ---
  async function resolveSpecTarget(specName: string | undefined) {
    if (!specName) return {};
    const machineNames = await Promise.resolve(deps.getMachineNames?.()).catch(() => undefined);
    const specs = synthesizeKernelSpecs(deps.getState?.()?.machines, machineNames);
    const hit = specs.find((s) => s.name === specName);
    if (!hit) return { kernelSpec: specName };
    return {
      kernelSpec: hit.name,
      ...(hit.machineId ? { runnerKernelSpec: "python3" } : {}),
      ...(hit.machineId ? { machineId: hit.machineId } : {}),
      ...(hit.deviceIds ? { deviceIds: hit.deviceIds } : {}),
      ...(hit.gpuMilliShare !== undefined ? { gpuMilliShare: hit.gpuMilliShare } : {}),
    };
  }

  function detectClientKind(req: RouteReq): "vscode" | "web" {
    const ua = (req.headers["user-agent"] ?? "").toLowerCase();
    if (
      ua.includes("vscode") ||
      ua.includes("node") ||
      req.auth?.authMethod === "bearer" ||
      req.headers.authorization ||
      req.query.token
    ) {
      return "vscode";
    }
    return "web";
  }

  // --- Sessions API ---
  t.route(
    "GET",
    "/jupyter-api/api/sessions",
    async (req) => {
      const grant = requireGrant(req);
      const active = await sessions.listSessions(grant, { activeOnly: true });
      return {
        status: 200,
        headers: { "cache-control": "no-store" },
        body: active.map(mapSessionModel),
      };
    },
    { auth: { capability: "notebooks:read" }, acceptJupyterToken: true, deferScopeToHandler: true },
  );

  t.route(
    "GET",
    "/jupyter-api/api/sessions/:sessionId",
    async (req) => {
      const grant = requireGrant(req);
      const sid = req.params?.sessionId ?? "";
      const session = await sessions.getSession(grant, sid);
      return {
        status: 200,
        headers: { "cache-control": "no-store" },
        body: mapSessionModel(session),
      };
    },
    { auth: { capability: "notebooks:read" }, acceptJupyterToken: true, deferScopeToHandler: true },
  );

  t.route(
    "POST",
    "/jupyter-api/api/sessions",
    async (req) => {
      assertJupyterXsrfAndOrigin(req);
      const grant = requireGrant(req);
      const principalId = req.auth?.principalId ?? "thermite";
      const body = asObj(req.body);
      const pathStr = typeof body.path === "string" ? body.path : "";
      const candidateNbId = pathStr ? extractNotebookIdFromJupyterPath(pathStr) : "";
      const existingNb = candidateNbId ? await store.getRawSummaryUnscoped(candidateNbId) : null;
      const kernelBody = asObj(body.kernel);
      const reqKernelId = typeof kernelBody.id === "string" ? kernelBody.id.trim() : "";
      const reqKernelName =
        typeof kernelBody.name === "string" ? kernelBody.name.trim() : undefined;

      if (reqKernelId) {
        const existingSession = await sessions.getSession(grant, reqKernelId);
        return {
          status: 201,
          headers: { "cache-control": "no-store" },
          body: mapSessionModel(existingSession),
        };
      }
      if (existingNb) {
        const existingActive = sessions.findActiveSessionForNotebook(existingNb.id);
        if (existingActive) {
          const verified = await sessions.getSession(grant, existingActive.sessionId);
          return {
            status: 201,
            headers: { "cache-control": "no-store" },
            body: mapSessionModel(verified),
          };
        }
      }

      const specTarget = await resolveSpecTarget(reqKernelName);
      const started = await sessions.startKernel(grant, principalId, {
        ...(existingNb ? { notebookId: existingNb.id } : {}),
        ...specTarget,
        clientKind: detectClientKind(req),
        ...(req.auth?.viaWebPairing ? { viaWebPairing: true } : {}),
      });
      return {
        status: 201,
        headers: { "cache-control": "no-store" },
        body: mapSessionModel(started),
      };
    },
    {
      auth: { capability: "notebooks:execute" },
      acceptJupyterToken: true,
      deferScopeToHandler: true,
    },
  );

  t.route(
    "PATCH",
    "/jupyter-api/api/sessions/:sessionId",
    async (req) => {
      assertJupyterXsrfAndOrigin(req);
      const grant = requireGrant(req);
      const sid = req.params?.sessionId ?? "";
      const session = await sessions.getSession(grant, sid);
      return {
        status: 200,
        headers: { "cache-control": "no-store" },
        body: mapSessionModel(session),
      };
    },
    {
      auth: { capability: "notebooks:execute" },
      acceptJupyterToken: true,
      deferScopeToHandler: true,
    },
  );

  t.route(
    "DELETE",
    "/jupyter-api/api/sessions/:sessionId",
    async (req) => {
      assertJupyterXsrfAndOrigin(req);
      const grant = requireGrant(req);
      const sid = req.params?.sessionId ?? "";
      await sessions.stopKernel(grant, sid, "jupyter_session_delete");
      return { status: 204, body: "" };
    },
    {
      auth: { capability: "notebooks:execute" },
      acceptJupyterToken: true,
      deferScopeToHandler: true,
    },
  );

  // --- Kernels API ---
  t.route(
    "GET",
    "/jupyter-api/api/kernels",
    async (req) => {
      const grant = requireGrant(req);
      const active = await sessions.listSessions(grant, { activeOnly: true });
      return {
        status: 200,
        headers: { "cache-control": "no-store" },
        body: active.map(mapKernelModel),
      };
    },
    { auth: { capability: "notebooks:read" }, acceptJupyterToken: true, deferScopeToHandler: true },
  );

  t.route(
    "POST",
    "/jupyter-api/api/kernels",
    async (req) => {
      assertJupyterXsrfAndOrigin(req);
      const grant = requireGrant(req);
      const principalId = req.auth?.principalId ?? "thermite";
      const body = asObj(req.body);
      const specName = typeof body.name === "string" ? body.name.trim() : undefined;
      const pathStr = typeof body.path === "string" ? body.path.trim() : "";
      const candidateNbId = pathStr ? extractNotebookIdFromJupyterPath(pathStr) : "";
      const existingNb = candidateNbId ? await store.getRawSummaryUnscoped(candidateNbId) : null;
      const specTarget = await resolveSpecTarget(specName);
      const started = await sessions.startKernel(grant, principalId, {
        ...(existingNb ? { notebookId: existingNb.id } : {}),
        ...specTarget,
        clientKind: detectClientKind(req),
        ...(req.auth?.viaWebPairing ? { viaWebPairing: true } : {}),
      });
      return {
        status: 201,
        headers: { "cache-control": "no-store" },
        body: mapKernelModel(started),
      };
    },
    {
      auth: { capability: "notebooks:execute" },
      acceptJupyterToken: true,
      deferScopeToHandler: true,
    },
  );

  t.route(
    "GET",
    "/jupyter-api/api/kernels/:kernelId",
    async (req) => {
      const grant = requireGrant(req);
      const kid = req.params?.kernelId ?? "";
      const session = await sessions.getSession(grant, kid);
      if (session.state === "stopped" || session.state === "disconnected") {
        throw new ThermiteError("NOT_FOUND", `Kernel "${kid}" is not running.`);
      }
      return {
        status: 200,
        headers: { "cache-control": "no-store" },
        body: mapKernelModel(session),
      };
    },
    { auth: { capability: "notebooks:read" }, acceptJupyterToken: true, deferScopeToHandler: true },
  );

  t.route(
    "DELETE",
    "/jupyter-api/api/kernels/:kernelId",
    async (req) => {
      assertJupyterXsrfAndOrigin(req);
      const grant = requireGrant(req);
      const kid = req.params?.kernelId ?? "";
      await sessions.stopKernel(grant, kid, "jupyter_kernel_delete");
      return { status: 204, body: "" };
    },
    {
      auth: { capability: "notebooks:execute" },
      acceptJupyterToken: true,
      deferScopeToHandler: true,
    },
  );

  t.route(
    "POST",
    "/jupyter-api/api/kernels/:kernelId/interrupt",
    async (req) => {
      assertJupyterXsrfAndOrigin(req);
      const grant = requireGrant(req);
      const kid = req.params?.kernelId ?? "";
      await sessions.interruptKernel(grant, kid);
      return { status: 204, body: "" };
    },
    {
      auth: { capability: "notebooks:execute" },
      acceptJupyterToken: true,
      deferScopeToHandler: true,
    },
  );

  t.route(
    "POST",
    "/jupyter-api/api/kernels/:kernelId/restart",
    async (req) => {
      assertJupyterXsrfAndOrigin(req);
      const grant = requireGrant(req);
      const kid = req.params?.kernelId ?? "";
      const restarted = await sessions.restartKernel(grant, kid);
      return {
        status: 200,
        headers: { "cache-control": "no-store" },
        body: mapKernelModel(restarted),
      };
    },
    {
      auth: { capability: "notebooks:execute" },
      acceptJupyterToken: true,
      deferScopeToHandler: true,
    },
  );

  // --- Lab Settings API (persisted in plugin_notebooks.user_settings) ---
  function resolveRequestedJupyterTheme(
    req: RouteReq,
  ): "JupyterLab Dark" | "JupyterLab Light" | null {
    const queryTheme = req.query.theme?.toLowerCase();
    if (queryTheme === "dark") return "JupyterLab Dark";
    if (queryTheme === "light") return "JupyterLab Light";
    const referer = req.headers.referer?.trim();
    if (referer) {
      try {
        const refTheme = new URL(referer).searchParams.get("theme")?.toLowerCase();
        if (refTheme === "dark") return "JupyterLab Dark";
        if (refTheme === "light") return "JupyterLab Light";
      } catch {
        // Ignore malformed Referer header.
      }
    }
    const cookieTheme = parseCookieHeader(req.headers.cookie)._thermite_nb_theme?.toLowerCase();
    if (cookieTheme === "dark") return "JupyterLab Dark";
    if (cookieTheme === "light") return "JupyterLab Light";
    return null;
  }

  function defaultOverridesForPlugin(
    pluginId: string,
    reqTheme: "JupyterLab Dark" | "JupyterLab Light" | null,
  ): Record<string, unknown> {
    if (pluginId === "@jupyter-notebook/application-extension:top") {
      return { visible: "no" };
    }
    if (pluginId === "@jupyterlab/apputils-extension:themes" && reqTheme) {
      return { theme: reqTheme };
    }
    return {};
  }

  t.route(
    "GET",
    "/jupyter-api/lab/api/settings",
    async (req) => {
      requireGrant(req);
      const principalId = req.auth?.principalId ?? "thermite";
      const catalog = loadSchemaCatalog();
      const saved = await store.listUserSettings(principalId);
      const reqTheme = resolveRequestedJupyterTheme(req);
      const items = [...catalog.values()].map((entry) => {
        const baseOverrides = defaultOverridesForPlugin(entry.id, reqTheme);
        const merged =
          entry.id === "@jupyterlab/apputils-extension:themes" && reqTheme
            ? { ...(saved.get(entry.id) ?? {}), theme: reqTheme }
            : { ...baseOverrides, ...(saved.get(entry.id) ?? {}) };
        return {
          id: entry.id,
          raw: JSON.stringify(merged, null, 2),
          schema: entry.schema,
          settings: merged,
          version: entry.version,
        };
      });
      return {
        status: 200,
        headers: { "cache-control": "no-store" },
        body: { settings: items },
      };
    },
    { auth: { capability: "notebooks:read" }, acceptJupyterToken: true, deferScopeToHandler: true },
  );

  t.route(
    "GET",
    "/jupyter-api/lab/api/settings/*pluginId",
    async (req) => {
      requireGrant(req);
      const principalId = req.auth?.principalId ?? "thermite";
      const pluginId = (req.params?.pluginId ?? "").replace(/^\/+/, "");
      const catalog = loadSchemaCatalog();
      const entry = catalog.get(pluginId);
      const saved = await store.getUserSettings(principalId, pluginId);
      const reqTheme = resolveRequestedJupyterTheme(req);
      const baseOverrides = defaultOverridesForPlugin(pluginId, reqTheme);
      const merged =
        pluginId === "@jupyterlab/apputils-extension:themes" && reqTheme
          ? { ...(saved ?? {}), theme: reqTheme }
          : { ...baseOverrides, ...(saved ?? {}) };
      return {
        status: 200,
        headers: { "cache-control": "no-store" },
        body: {
          id: pluginId,
          raw: JSON.stringify(merged, null, 2),
          schema: entry?.schema ?? { type: "object", properties: {} },
          settings: merged,
          version: entry?.version ?? "4.6.7",
        },
      };
    },
    { auth: { capability: "notebooks:read" }, acceptJupyterToken: true, deferScopeToHandler: true },
  );

  t.route(
    "PUT",
    "/jupyter-api/lab/api/settings/*pluginId",
    async (req) => {
      assertJupyterXsrfAndOrigin(req);
      requireGrant(req);
      const principalId = req.auth?.principalId ?? "thermite";
      const pluginId = (req.params?.pluginId ?? "").replace(/^\/+/, "");
      if (!pluginId || pluginId.length > 256) {
        throw new ThermiteError("VALIDATION_ERROR", "Invalid settings pluginId.");
      }
      const body = asObj(req.body);
      let settingsObj: Record<string, unknown> = {};
      if (typeof body.raw === "string") {
        try {
          const parsed = JSON.parse(body.raw);
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            settingsObj = parsed as Record<string, unknown>;
          }
        } catch {
          throw new ThermiteError("VALIDATION_ERROR", "Malformed raw settings JSON.");
        }
      } else {
        settingsObj = body;
      }
      await store.putUserSettings(principalId, pluginId, settingsObj);
      return { status: 204, body: "" };
    },
    {
      auth: { capability: "notebooks:write" },
      acceptJupyterToken: true,
      deferScopeToHandler: true,
    },
  );

  // --- Lab Themes & Translations (0-404 Notebook 7 boot assets) ---
  t.route(
    "GET",
    "/jupyter-api/lab/api/themes/*path",
    async (req) => {
      const rel = req.params?.path ?? "";
      const filePath = safeStaticFileInDir(JUPYTER_THEMES_DIR, rel);
      if (!filePath || !existsSync(filePath)) {
        throw new ThermiteError("NOT_FOUND", "Theme asset not found.");
      }
      const bytes = await readFile(filePath);
      const mime = MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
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

  t.route(
    "GET",
    "/jupyter-api/lab/api/translations",
    async () => ({
      status: 200,
      headers: { "cache-control": "public, max-age=3600" },
      body: {
        data: {
          en: { displayName: "English", nativeName: "English" },
        },
        message: "",
      },
    }),
    { auth: "public" },
  );

  t.route(
    "GET",
    "/jupyter-api/lab/api/translations/*locale",
    async () => ({
      status: 200,
      headers: { "cache-control": "public, max-age=3600" },
      body: {
        data: {},
        message: "",
      },
    }),
    { auth: "public" },
  );

  // --- Ancillary Notebook 7 endpoints preventing noisy 404s ---
  t.route(
    "GET",
    "/jupyter-api/lsp/status",
    async () => ({
      status: 200,
      headers: { "cache-control": "no-store" },
      body: { status: "ok", sessions: {}, specs: {}, version: 2 },
    }),
    { auth: { capability: "notebooks:read" }, acceptJupyterToken: true, deferScopeToHandler: true },
  );

  t.route("GET", "/jupyter-api/api/nbconvert", async () => ({ status: 200, body: {} }), {
    auth: { capability: "notebooks:read" },
    acceptJupyterToken: true,
    deferScopeToHandler: true,
  });

  t.route("GET", "/jupyter-api/api/terminals", async () => ({ status: 200, body: [] }), {
    auth: { capability: "notebooks:read" },
    acceptJupyterToken: true,
    deferScopeToHandler: true,
  });

  t.route(
    "GET",
    "/jupyter-api/lab/api/workspaces",
    async () => ({ status: 200, body: { workspaces: { ids: [], values: [] } } }),
    { auth: { capability: "notebooks:read" }, acceptJupyterToken: true, deferScopeToHandler: true },
  );

  t.route(
    "GET",
    "/jupyter-api/lab/api/workspaces/*id",
    async (req) => ({
      status: 200,
      body: { data: {}, metadata: { id: req.params?.id ?? "default" } },
    }),
    { auth: { capability: "notebooks:read" }, acceptJupyterToken: true, deferScopeToHandler: true },
  );

  t.route(
    "PUT",
    "/jupyter-api/lab/api/workspaces/*id",
    async (req) => {
      assertJupyterXsrfAndOrigin(req);
      return { status: 204, body: "" };
    },
    {
      auth: { capability: "notebooks:write" },
      acceptJupyterToken: true,
      deferScopeToHandler: true,
    },
  );

  t.route(
    "GET",
    "/jupyter-api/lab/api/licenses",
    async () => {
      if (existsSync(JUPYTER_LICENSES_FILE)) {
        const raw = await readFile(JUPYTER_LICENSES_FILE, "utf8");
        return {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "public, max-age=3600",
          },
          body: raw,
        };
      }
      return { status: 200, body: { packages: [] } };
    },
    { auth: "public" },
  );
}
