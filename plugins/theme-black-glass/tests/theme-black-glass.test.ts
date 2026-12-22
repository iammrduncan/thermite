import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createPluginHost,
  type PluginSql,
  validateAndSanitizeThemeCss,
} from "@thermite/core/plugin";
import {
  type LoadPluginFromDiskOptions,
  loadPluginFromDisk,
} from "../../../packages/control/src/plugins/loader.ts";

const SLUG = "theme-black-glass";
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type Rgba = readonly [number, number, number, number];

function parseColor(raw: string): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(raw)?.[1];
  if (hex) {
    const n = Number.parseInt(hex, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const rgb = /^rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)$/.exec(raw);
  assert.ok(rgb, `unexpected color syntax: ${raw}`);
  return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), Number(rgb[4])];
}
const over = (top: Rgba, under: Rgba): Rgba => {
  const mix = (i: 0 | 1 | 2) => top[i] * top[3] + under[i] * (1 - top[3]);
  return [mix(0), mix(1), mix(2), 1];
};
function luminance([r, g, b]: Rgba): number {
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
function contrast(a: Rgba, b: Rgba): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const css = validateAndSanitizeThemeCss(
  await readFile(resolve(PLUGIN_DIR, "theme.css"), "utf8"),
  SLUG,
).css;
const token = (name: string): Rgba => {
  const value = new RegExp(`${name}: ([^;]+);`).exec(css)?.[1];
  assert.ok(value, `theme.css must define ${name}`);
  return parseColor(value);
};

const TEXT = [
  "--foreground",
  "--soft",
  "--muted-foreground",
  "--brand-accent",
  "--destructive",
  "--good",
  "--working",
  "--needs",
  "--wrong",
  "--idle",
];

test("text on a glass pane keeps 4.5:1 with pure white fire behind it", () => {
  const white: Rgba = [255, 255, 255, 1];
  for (const pane of ["--glass-card", "--glass-sidebar", "--glass-bar", "--glass-popover"]) {
    const behind = over(token(pane), over(token("--glass-background"), white));
    for (const text of TEXT) {
      const ratio = contrast(token(text), behind);
      assert.ok(ratio >= 4.5, `${text} on ${pane}: ${ratio.toFixed(2)}:1`);
    }
  }
});

test("text on the solid panes of Cozy and Crisp keeps 7:1, and status text 7:1 on its tint", () => {
  for (const pane of ["--background", "--card", "--sidebar", "--popover", "--surface-header"]) {
    for (const text of TEXT) {
      const ratio = contrast(token(text), token(pane));
      assert.ok(ratio >= 7, `${text} on ${pane}: ${ratio.toFixed(2)}:1`);
    }
  }
  for (const status of ["--good", "--working", "--needs", "--wrong", "--idle"]) {
    const ratio = contrast(token(status), token(`${status}-tint`));
    assert.ok(ratio >= 7, `${status} on its tint: ${ratio.toFixed(2)}:1`);
  }
  assert.ok(contrast(token("--primary-foreground"), token("--primary")) >= 7);
});

test("Light mode, Dark mode and the system default all get the same dark palette", () => {
  const values = new Map<string, string[]>();
  for (const [, name = "", value = ""] of css.matchAll(/^\s*(--[\w-]+|color-scheme): ([^;]+);/gm)) {
    values.set(name, [...(values.get(name) ?? []), value]);
  }
  assert.deepEqual(values.get("color-scheme"), ["dark", "dark", "dark"]);
  for (const [name, found] of values) {
    assert.equal(found.length, 3, `${name} must be set in all three blocks`);
    assert.equal(new Set(found).size, 1, `${name} must not differ between modes`);
  }
});

test("loading from disk serves the theme and every browser module the UI entry imports", async () => {
  // A tagged-template function without begin/unsafe: the loader then skips schema creation.
  const sql = (async () => []) as unknown as PluginSql;
  const secrets = { forPlugin: () => ({}) } as unknown as LoadPluginFromDiskOptions["secrets"];
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async (name) => assert.fail(`the theme must not call ${name}`),
  });
  const loaded = await loadPluginFromDisk({
    pluginsDir: dirname(PLUGIN_DIR),
    slug: SLUG,
    sql,
    secrets,
    pluginHost,
  });
  assert.match(loaded.cssEntry ?? "", /^\/v1\/plugins\/theme-black-glass\/theme\.css\?v=/);
  assert.deepEqual(loaded.theme?.modes, ["dark"]);

  const manifest = JSON.parse(await readFile(resolve(PLUGIN_DIR, "plugin.json"), "utf8"));
  const entry: string = manifest.extensions["com.usethermite"].uiEntry;
  const get = async (path: string) => {
    const route = pluginHost.routes.get(`GET ${path}`);
    assert.ok(route, `GET ${path} must be served`);
    assert.equal(route.auth, "public");
    const req = { query: {}, headers: {} } as Parameters<typeof route.handler>[0];
    const res = await route.handler(req);
    assert.equal(res.status, 200);
    assert.match(res.headers?.["content-type"] ?? "", /^text\/javascript/);
    return String(res.body);
  };
  const imports = [...(await get(entry)).matchAll(/from "(\.[^"]+)"/g)].map((m) => m[1] ?? "");
  assert.deepEqual(imports, ["./burn.mjs"]);
  for (const spec of imports) {
    const { pathname } = new URL(spec, `http://control.example.com${entry}`);
    assert.match(await get(pathname), /export function startBurn/);
  }
});

/** The few browser globals `client.mjs` touches. WebGL2 is absent, as on a machine without a GPU. */
function fakeBrowser(theme: string, surface: string) {
  const observers = new Set<() => void>();
  let canvases = 0;
  const root = { dataset: { theme, uiStyle: surface } };
  const document = {
    documentElement: root,
    adoptedStyleSheets: [] as unknown[],
    body: { prepend: () => canvases++ },
    createElement: () => ({
      dataset: {},
      style: {},
      setAttribute() {},
      getContext: () => null,
      remove: () => canvases--,
    }),
  };
  class FakeObserver {
    readonly #notify: () => void;
    constructor(notify: () => void) {
      this.#notify = notify;
    }
    observe() {
      observers.add(this.#notify);
    }
    disconnect() {
      observers.delete(this.#notify);
    }
  }
  const globals = {
    document,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    MutationObserver: FakeObserver,
    CSSStyleSheet: class {
      replaceSync() {}
    },
  };
  return {
    globals,
    observers,
    sheets: () => document.adoptedStyleSheets.length,
    canvases: () => canvases,
    show(nextTheme: string, nextSurface: string) {
      root.dataset = { theme: nextTheme, uiStyle: nextSurface };
      for (const notify of observers) notify();
    },
  };
}

test("the browser module follows theme and surface, leaves no dead canvas, and replaces itself", async () => {
  const browser = fakeBrowser(SLUG, "cozy");
  const saved = Object.keys(browser.globals).map((key) => [
    key,
    Object.getOwnPropertyDescriptor(globalThis, key),
  ]) as [string, PropertyDescriptor | undefined][];
  for (const [key, value] of Object.entries(browser.globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  try {
    const url = new URL("../ui/client.mjs", import.meta.url).href;
    await import(`${url}?load=1`);
    assert.equal(browser.sheets(), 0, "nothing runs on Cozy");
    browser.show(SLUG, "glass");
    assert.equal(browser.sheets(), 1);
    assert.equal(browser.canvases(), 0, "without WebGL2 no black canvas is left over the gradient");

    await import(`${url}?load=2`);
    assert.equal(browser.observers.size, 1, "a reload must not leave the old copy running");
    assert.equal(browser.sheets(), 1);

    browser.show("theme-cobalt", "glass");
    assert.equal(browser.sheets(), 0, "another theme must not keep this theme's rules");
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
