import { fileURLToPath } from "node:url";
import { lucideIcons } from "@iammrduncan/magnesium/vite/lucide-icons";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const singleFile = process.env.THERMITE_MOCKUP_SINGLEFILE === "1";
const mockupBase = process.env.THERMITE_MOCKUP_BASE || "./";

function inlineMockupSingleFilePlugin(): Plugin {
  return {
    name: "thermite-mockup-singlefile",
    enforce: "post",
    generateBundle(_options, bundle) {
      const htmlEntry = Object.values(bundle).find(
        (item) => item.type === "asset" && item.fileName.endsWith(".html"),
      );
      if (htmlEntry?.type !== "asset") return;

      let html =
        typeof htmlEntry.source === "string"
          ? htmlEntry.source
          : new TextDecoder().decode(htmlEntry.source);

      for (const [key, item] of Object.entries(bundle)) {
        if (item.type === "asset" && item.fileName.endsWith(".css")) {
          const css =
            typeof item.source === "string" ? item.source : new TextDecoder().decode(item.source);
          const escaped = css.replace(/<\/style/gi, "<\\/style");
          const linkRe = new RegExp(
            `<link[^>]+href=["'][^"']*${item.fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'][^>]*>`,
            "i",
          );
          if (linkRe.test(html)) {
            html = html.replace(linkRe, () => `<style>${escaped}</style>`);
          } else {
            html = html.replace("</head>", () => `<style>${escaped}</style></head>`);
          }
          delete bundle[key];
        } else if (item.type === "chunk" && item.isEntry) {
          const escaped = item.code
            .replace(/__VITE_PRELOAD__[a-f0-9]+/g, "void 0")
            .replace(/<\/script/gi, "<\\/script");
          const scriptRe = new RegExp(
            `<script[^>]+src=["'][^"']*${item.fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'][^>]*>\\s*</script>`,
            "i",
          );
          if (scriptRe.test(html)) {
            html = html.replace(scriptRe, () => `<script type="module">${escaped}</script>`);
          } else {
            html = html.replace(
              "</body>",
              () => `<script type="module">${escaped}</script></body>`,
            );
          }
          delete bundle[key];
        }
      }

      htmlEntry.source = html;
    },
  };
}

function serveMockupAtRootPlugin(): Plugin {
  return {
    name: "thermite-mockup-root",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url === "/" || req.url?.startsWith("/?")) {
          req.url = req.url.replace(/^\/(\?|$)/, "/mockup.html$1");
        }
        next();
      });
    },
  };
}

export default defineConfig({
  base: mockupBase,
  plugins: [
    serveMockupAtRootPlugin(),
    react(),
    tailwindcss(),
    lucideIcons(),
    ...(singleFile ? [inlineMockupSingleFilePlugin()] : []),
  ],
  optimizeDeps: {
    exclude: ["lucide-react"],
  },
  server: {
    host: "127.0.0.1",
    port: 5175,
    strictPort: true,
    // Strictly loopback-bound mockup dev server; allow reverse-proxy Host headers (e.g. local tunnels).
    allowedHosts: true,
  },
  build: {
    outDir: "dist-mockup",
    emptyOutDir: true,
    assetsInlineLimit: singleFile ? 100_000_000 : 4096,
    cssCodeSplit: !singleFile,
    ...(singleFile ? { modulePreload: false } : {}),
    rollupOptions: {
      input: {
        mockup: fileURLToPath(new URL("./mockup.html", import.meta.url)),
      },
      ...(singleFile
        ? {
            output: {
              codeSplitting: false,
            },
          }
        : {}),
    },
  },
});
