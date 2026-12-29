import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { lucideIcons } from "@iammrduncan/magnesium/vite/lucide-icons";
import tailwindcss from "@tailwindcss/vite";
import { DOCS_MANIFEST_SECTIONS, DocsManifestSchema } from "@thermite/core/registries";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { type DocPage, parseFrontmatter } from "./src/portal/docs-helpers.ts";

const control = process.env.THERMITE_CONTROL_URL ?? "http://127.0.0.1:8800";

const VIRTUAL_PORTAL_DOCS_ID = "virtual:thermite-portal-docs";
const RESOLVED_VIRTUAL_PORTAL_DOCS_ID = `\0${VIRTUAL_PORTAL_DOCS_ID}`;
const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const UI_PKG_VERSION = String(
  (
    JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
      version?: string;
    }
  ).version ?? "1.0.0-alpha.3",
);
const MANIFEST_PATH = resolve(REPO_ROOT, "docs/manifest.json");
const SECTION_RANK = new Map<string, number>(
  DOCS_MANIFEST_SECTIONS.map((section, idx) => [section, idx]),
);

function thermitePortalDocs(): Plugin {
  const watchedFiles = new Set<string>([MANIFEST_PATH]);

  return {
    name: "thermite-portal-docs",
    resolveId(id) {
      if (id === VIRTUAL_PORTAL_DOCS_ID) return RESOLVED_VIRTUAL_PORTAL_DOCS_ID;
      return null;
    },
    load(id) {
      if (id !== RESOLVED_VIRTUAL_PORTAL_DOCS_ID) return null;

      watchedFiles.clear();
      watchedFiles.add(MANIFEST_PATH);
      this.addWatchFile(MANIFEST_PATH);

      const manifest = DocsManifestSchema.parse(JSON.parse(readFileSync(MANIFEST_PATH, "utf8")));
      const portalEntries = manifest.entries
        .map((entry, idx) => ({ entry, idx }))
        .filter(({ entry }) => entry.surfaces.includes("portal"))
        .sort((a, b) => {
          const secDiff =
            (SECTION_RANK.get(a.entry.section) ?? Number.MAX_SAFE_INTEGER) -
            (SECTION_RANK.get(b.entry.section) ?? Number.MAX_SAFE_INTEGER);
          if (secDiff !== 0) return secDiff;
          const orderDiff =
            (a.entry.order ?? Number.MAX_SAFE_INTEGER) - (b.entry.order ?? Number.MAX_SAFE_INTEGER);
          return orderDiff !== 0 ? orderDiff : a.idx - b.idx;
        });

      const docs: DocPage[] = portalEntries.map(({ entry }) => {
        const filePath = resolve(REPO_ROOT, entry.repoPath);
        if (filePath !== REPO_ROOT && !filePath.startsWith(`${REPO_ROOT}${sep}`)) {
          throw new Error(`Portal doc path escapes repository root: ${entry.repoPath}`);
        }
        watchedFiles.add(filePath);
        this.addWatchFile(filePath);

        const raw = readFileSync(filePath, "utf8");
        const format: DocPage["format"] =
          entry.format === "text" || entry.format === "yaml" || entry.format === "json"
            ? "text"
            : "markdown";

        if (format === "markdown") {
          const fm = parseFrontmatter(raw);
          const description = entry.description ?? fm.description;
          return {
            slug: entry.slug,
            ...(entry.aliases?.length ? { aliases: entry.aliases } : {}),
            title: entry.title || fm.title || entry.slug,
            ...(description ? { description } : {}),
            section: entry.section,
            repoPath: entry.repoPath,
            format,
            content: fm.body,
            ...(fm.title ? { frontmatterTitle: fm.title } : {}),
            ...(entry.websiteSlug !== undefined ? { websiteSlug: entry.websiteSlug } : {}),
            ...(entry.websitePath ? { websitePath: entry.websitePath } : {}),
          };
        }

        return {
          slug: entry.slug,
          ...(entry.aliases?.length ? { aliases: entry.aliases } : {}),
          title: entry.title,
          ...(entry.description ? { description: entry.description } : {}),
          section: entry.section,
          repoPath: entry.repoPath,
          format,
          content: raw,
          ...(entry.websiteSlug !== undefined ? { websiteSlug: entry.websiteSlug } : {}),
          ...(entry.websitePath ? { websitePath: entry.websitePath } : {}),
        };
      });

      return `export const PORTAL_DOCS = ${JSON.stringify(docs)};\nexport default PORTAL_DOCS;\n`;
    },
    handleHotUpdate({ file, server }) {
      const normalized = resolve(file);
      if (!watchedFiles.has(normalized)) return;
      const mod = server.moduleGraph.getModuleById(RESOLVED_VIRTUAL_PORTAL_DOCS_ID);
      if (mod) {
        server.moduleGraph.invalidateModule(mod);
        server.ws.send({ type: "full-reload" });
      }
    },
  };
}

export default defineConfig({
  base: "./",
  define: {
    __THERMITE_UI_VERSION__: JSON.stringify(UI_PKG_VERSION),
  },
  plugins: [thermitePortalDocs(), react(), tailwindcss(), lucideIcons()],
  optimizeDeps: {
    exclude: ["lucide-react"],
  },
  server: {
    port: 5173,
    proxy: {
      "/v1": control,
      "/mcp": control,
      "/nats": { target: control, ws: true },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        index: fileURLToPath(new URL("./index.html", import.meta.url)),
        docs: fileURLToPath(new URL("./docs.html", import.meta.url)),
      },
      output: {
        codeSplitting: {
          includeDependenciesRecursively: false,
          groups: [
            {
              name: "react-vendor",
              priority: 40,
              test: /\/node_modules\/(?:react|react-dom|scheduler)\//,
            },
            {
              name: "markdown-vendor",
              priority: 25,
              test: /\/node_modules\/(?:streamdown|@streamdown|remark|rehype|micromark|mdast|hast|unist|unified)/,
            },
            {
              name: "core-vendor",
              priority: 20,
              test: /\/node_modules\/zod\//,
            },
          ],
        },
      },
    },
  },
});
