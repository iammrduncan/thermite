import { readFileSync } from "node:fs";
import { type PluginManifest, type PluginSetup, parsePluginManifest } from "@thermite/core/plugin";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

export const THEME_BLACK_GLASS_MANIFEST: PluginManifest = parsePluginManifest(
  JSON.parse(read("../plugin.json")),
);

const SCRIPT_HEADERS = {
  "content-type": "text/javascript; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

/** Control mounts `theme.css` itself; this adds the two static browser modules behind it. */
export function createThemeBlackGlassPlugin(): { manifest: PluginManifest; setup: PluginSetup } {
  const client = read("../ui/client.mjs");
  const burn = read("../ui/burn.mjs");
  return {
    manifest: THEME_BLACK_GLASS_MANIFEST,
    setup: (t) => {
      t.route("GET", "/ui.js", () => ({ status: 200, headers: SCRIPT_HEADERS, body: client }), {
        auth: "public",
      });
      t.route("GET", "/burn.mjs", () => ({ status: 200, headers: SCRIPT_HEADERS, body: burn }), {
        auth: "public",
      });
    },
  };
}
