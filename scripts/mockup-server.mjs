#!/usr/bin/env node
/**
 * Multi-phase real-app mockup server (`npm run ui:mockup`).
 *
 * Auto-discovers commit-pinned real-app patch mockups in:
 *   - docs/plan/v1/mockups/<slug>/            (active Gate 4 phases)
 *   - docs/plan/v1/mockups/<slug>.html        (active external surfaces with a phase doc)
 *   - docs/plan/v1/mockups/_completed/<slug>/ (archived completed phases)
 *   - baseline                                (live working-tree v1 app)
 *
 * Each app phase materializes its pinned `baseCommit` into `.internal/mockup-cache/`,
 * applies its real inline `ui.patch` + optional `mock.ts`, builds with Vite (~500ms,
 * content-hash cached), and serves under `/phase/<slug>/` without touching live `v1`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildPhaseBundle,
  discoverMockupPhases,
  MOCKUPS_DIR_REL,
  toCatalogResponse,
} from "./mockup-lib.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const HOST = process.env.THERMITE_MOCKUP_HOST || "127.0.0.1";
const PORT = Number(process.env.THERMITE_MOCKUP_PORT || process.env.PORT || 5175);

// Standalone reviews share the phase picker and URLs, but have no patch to
// validate, export or warm. Keep the existing default and prefer pinned phases.
function discoverPreviews() {
  const phases = discoverMockupPhases(REPO_ROOT);
  const dir = join(REPO_ROOT, MOCKUPS_DIR_REL);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const id = /^([a-z0-9][a-z0-9-]*)\.html$/.exec(entry.name)?.[1];
    if (!id || id === "baseline" || phases.all.some((p) => p.id === id)) continue;
    const phaseDoc = `docs/plan/v1/phases/${id}.md`;
    if (!existsSync(join(REPO_ROOT, phaseDoc))) continue;
    const preview = {
      id,
      htmlPath: join(dir, entry.name),
      status: "active",
      manifest: { title: id.replaceAll("-", " "), phaseDoc },
    };
    phases.active.push(preview);
    phases.all.push(preview);
  }
  return phases;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ico": "image/x-icon",
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function sendErrorPage(res, status, title, detail) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>${escapeHtml(title)}</title>
<style>body{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;max-width:820px;margin:40px auto;padding:0 20px;line-height:1.5;background:#111;color:#eee}pre{background:#1b1b1b;border:1px solid #333;padding:14px;border-radius:6px;overflow:auto;white-space:pre-wrap}a{color:#fb923c}</style>
</head>
<body>
<h2>${escapeHtml(title)}</h2>
<pre>${escapeHtml(detail)}</pre>
<p><a href="/phase/baseline/">Open baseline live v1 app</a></p>
</body></html>`);
}

function safeAssetPath(distDir, relPath) {
  const clean = relPath.replace(/^\/+/, "");
  if (!clean || clean === "index.html" || clean === "mockup.html") {
    return join(distDir, "mockup.html");
  }
  const resolved = resolve(distDir, clean);
  if (!resolved.startsWith(`${distDir}/`) && resolved !== distDir) return null;
  return resolved;
}

const BUNDLED_PLUGINS_ROOT = resolve(REPO_ROOT, "packages/control/src/plugins");

function resolveBundledPluginUiFile(slug) {
  if (!/^[a-z0-9-]+$/.test(slug)) return null;
  const candidate = resolve(BUNDLED_PLUGINS_ROOT, slug, "ui", "client.mjs");
  if (!candidate.startsWith(`${BUNDLED_PLUGINS_ROOT}/`)) return null;
  return existsSync(candidate) && statSync(candidate).isFile() ? candidate : null;
}

const server = createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || "/", `http://${HOST}:${PORT}`);
    const pathname = reqUrl.pathname;

    if (pathname === "/__mockup/phases") {
      const discovered = discoverPreviews();
      return sendJson(res, 200, toCatalogResponse(discovered));
    }

    // Auto-serve every bundled Control plugin's real UI ESM bundle (`packages/control/src/plugins/<slug>/ui/client.mjs`)
    // so mockups always match live Thermite (Morning Desk Home, Inbox, Thermy, Dashboards, Notebooks, NATS, Web, etc.).
    const pluginUiMatch = /^\/v1\/plugins\/([a-z0-9-]+)\/ui\.js$/.exec(pathname);
    if (pluginUiMatch) {
      const abs = resolveBundledPluginUiFile(pluginUiMatch[1]);
      if (abs) {
        res.writeHead(200, {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(readFileSync(abs));
        return;
      }
    }

    // Lightweight keep-alive SSE stub for Thermy's live EventSource in mockup mode.
    if (pathname === "/v1/plugins/thermy/stream") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write('event: ready\ndata: {"ok":true}\n\n');
      const timer = setInterval(() => {
        if (!res.writableEnded) res.write(": ping\n\n");
      }, 25_000);
      timer.unref?.();
      req.on("close", () => clearInterval(timer));
      return;
    }

    if (pathname === "/" || pathname === "/mockup.html") {
      const discovered = discoverPreviews();
      const requested = reqUrl.searchParams.get("phase");
      const target =
        requested === "baseline" || discovered.all.some((p) => p.id === requested)
          ? requested
          : discovered.defaultPhaseId;
      const nextParams = new URLSearchParams(reqUrl.searchParams);
      nextParams.delete("phase");
      const qs = nextParams.toString();
      const loc = `/phase/${encodeURIComponent(target)}/${qs ? `?${qs}` : ""}`;
      res.writeHead(302, { location: loc, "cache-control": "no-store" });
      res.end();
      return;
    }

    const phaseMatch = /^\/phase\/([^/]+)(\/.*)?$/.exec(pathname);
    if (!phaseMatch) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }

    const slug = decodeURIComponent(phaseMatch[1]);
    const rest = phaseMatch[2] || "";
    if (!rest) {
      const qs = reqUrl.search || "";
      res.writeHead(302, { location: `/phase/${encodeURIComponent(slug)}/${qs}` });
      res.end();
      return;
    }

    const discovered = discoverPreviews();
    const phase = slug === "baseline" ? null : discovered.all.find((p) => p.id === slug);
    if (slug !== "baseline" && !phase) {
      return sendErrorPage(
        res,
        404,
        `Mockup phase "${slug}" not found`,
        `Available phases: ${["baseline", ...discovered.all.map((p) => p.id)].join(", ")}`,
      );
    }

    if (phase?.htmlPath) {
      // Only serve the discovered document. Its parent contains unrelated reviews.
      if (rest !== "/" && rest !== "/index.html" && rest !== "/mockup.html") {
        res.writeHead(404);
        return res.end("Asset not found");
      }
      const html = readFileSync(phase.htmlPath);
      res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-store" });
      return res.end(html);
    }

    const built = await buildPhaseBundle(REPO_ROOT, phase, {
      base: `/phase/${encodeURIComponent(slug)}/`,
      singleFile: false,
    });
    if (built.rebuilt) {
      console.log(`[mockup] built phase "${slug}" in ${built.durationMs}ms`);
    }

    const filePath = safeAssetPath(built.distDir, rest);
    if (!filePath || !existsSync(filePath) || !statSync(filePath).isFile()) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Asset not found");
      return;
    }

    const ext = extname(filePath).toLowerCase();
    const isHtml = ext === ".html";
    res.writeHead(200, {
      "content-type": MIME[ext] || "application/octet-stream",
      "cache-control": isHtml ? "no-store" : "public, max-age=31536000, immutable",
    });
    res.end(readFileSync(filePath));
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    console.error(`[mockup] error: ${msg}`);
    sendErrorPage(res, 500, "Mockup build error", msg);
  }
});

server.listen(PORT, HOST, () => {
  const discovered = discoverPreviews();
  console.log(
    `[mockup] Thermite Real-App Patch Mockup Server listening on http://${HOST}:${PORT}/`,
  );
  console.log(
    `[mockup] active phases: ${discovered.active.map((p) => p.id).join(", ") || "(none)"} | archived: ${discovered.archived.map((p) => p.id).join(", ") || "(none)"}`,
  );

  // Pre-warm active phases in the background so first browser load is instant.
  void (async () => {
    for (const phase of discovered.active) {
      if (phase.htmlPath) continue;
      try {
        const res = await buildPhaseBundle(REPO_ROOT, phase, {
          base: `/phase/${encodeURIComponent(phase.id)}/`,
          singleFile: false,
        });
        console.log(
          `[mockup] warmed "${phase.id}" (${res.rebuilt ? `built in ${res.durationMs}ms` : "cache hit"})`,
        );
      } catch (err) {
        console.error(
          `[mockup] warm failed for "${phase.id}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  })();
});
