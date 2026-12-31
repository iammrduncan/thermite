import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost, validateAndSanitizeThemeCss } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { bootControlRuntime, resolveActiveTheme } from "../src/index.ts";
import {
  loadPluginFromDisk,
  readLocalPluginManifest,
  resolvePluginsDir,
} from "../src/plugins/loader.ts";
import { migrateControlDb } from "../src/record/index.ts";
import { createSecretsStore } from "../src/secrets.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

function ownerAuth() {
  return {
    principalId: "owner:theme-test",
    grant: createGrantFromProfile({
      id: "grant-owner-theme",
      label: "theme-plugins-test-owner",
      profile: "owner",
      grantedBy: "test",
    }),
    nowMs: Date.now(),
  };
}

async function createMinimalPortalDist(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "index.html"),
    '<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Thermite</title></head><body><div id="root">app</div></body></html>',
    "utf8",
  );
  await writeFile(
    join(dir, "docs.html"),
    '<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Thermite Docs</title></head><body><div id="root">docs</div></body></html>',
    "utf8",
  );
}

describe("Pluggable CSS themes (bundled themes, CSS-only loader, settings validation & zero-FOUC HTML)", () => {
  test("all 4 bundled theme plugins parse cleanly, pass validateAndSanitizeThemeCss, and expose Cozy/Glass/scrollbar harmony", async () => {
    const pluginsDir = resolvePluginsDir(undefined, {});
    assert.ok(pluginsDir, "repo plugins directory must resolve");

    const expected = [
      {
        slug: "theme-cobalt",
        label: "Cobalt",
        tokenSnippets: [
          "--primary: #0c5db9;",
          "--brand-accent-tint: #e8f3ff;",
          "--brand-mark: #2589f5;",
          "--working: #4f46e5;",
          "--working-tint: #eef0ff;",
          "--primary: #38b2f6;",
          "--primary-foreground: #08101c;",
          "--brand-accent: #5cb8ff;",
          "--brand-accent-tint: #112744;",
          "--brand-mark: #38bdf8;",
          "--working: #818cf8;",
          "--working-tint: #1c1e42;",
        ],
      },
      { slug: "theme-dracula", label: "Dracula", tokenSnippets: ["#282a36", "#bd93f9"] },
      { slug: "theme-slate", label: "Slate", tokenSnippets: ["#4338ca", "#818cf8"] },
      {
        slug: "theme-high-contrast",
        label: "High Contrast",
        tokenSnippets: [
          "#ff9d2e",
          "--glass-blur: 0px;",
          "--glass-canvas-bg: var(--background);",
          "--glass-edge: var(--border);",
          "--glass-sheen: none;",
        ],
      },
    ] as const;

    for (const item of expected) {
      const manifest = await readLocalPluginManifest(pluginsDir, item.slug);
      assert.ok(manifest, `manifest must exist for ${item.slug}`);
      const ext = manifest.extensions["com.usethermite"];
      assert.equal(ext.control, undefined, `${item.slug} must be CSS-only (no control entry)`);
      assert.equal(ext.css, "./theme.css");
      assert.equal(ext.theme?.label, item.label);
      assert.ok(ext.theme?.swatches?.bg && ext.theme?.swatches?.accent);
      assert.ok(ext.theme?.modes?.includes("light") && ext.theme?.modes?.includes("dark"));

      const rawCss = await readFile(join(pluginsDir, item.slug, "theme.css"), "utf8");
      const sanitized = validateAndSanitizeThemeCss(rawCss, item.slug);
      assert.match(sanitized.hash, /^[0-9a-f]{12}$/);
      assert.ok(sanitized.css.includes(":root.light"), `${item.slug} must style :root.light`);
      assert.ok(sanitized.css.includes(":root.dark"), `${item.slug} must style :root.dark`);
      for (const token of [
        "--surface-header",
        "--sidebar",
        "--border",
        "--good",
        "--good-tint",
        "--good-edge",
        "--working",
        "--working-tint",
        "--working-edge",
        "--needs",
        "--needs-tint",
        "--needs-card",
        "--needs-edge",
        "--wrong",
        "--wrong-tint",
        "--wrong-edge",
        "--cozy-canvas-bg",
        "--cozy-card",
        "--cozy-sidebar",
        "--cozy-surface-header",
        "--glass-canvas-bg",
        "--scrollbar-thumb",
        "--scrollbar-thumb-hover",
        "--scrollbar-thumb-active",
      ]) {
        const occurrences = sanitized.css.match(new RegExp(`${token}:`, "g"))?.length ?? 0;
        assert.ok(
          occurrences >= 3,
          `${item.slug} must define ${token} in light, @media dark, and :root.dark (found ${occurrences})`,
        );
      }
      if (item.slug === "theme-high-contrast") {
        for (const hcToken of [
          "--glass-blur: 0px;",
          "--glass-saturate: 100%;",
          "--glass-sheen: none;",
          "--glass-canvas-bg: var(--background);",
          "--glass-edge: var(--border);",
        ]) {
          const count = sanitized.css.split(hcToken).length - 1;
          assert.equal(
            count,
            3,
            `theme-high-contrast must lock "${hcToken}" in light, @media dark, and :root.dark (found ${count})`,
          );
        }
      }
      for (const snippet of item.tokenSnippets) {
        assert.ok(
          sanitized.css.includes(snippet),
          `${item.slug} must preserve expected palette token ${snippet}`,
        );
      }
    }
  });

  test("CSS-only lifecycle: install, headers/etag/immutable, 0 PG schemas, settings validation, zero-FOUC injection, auto-reset on disable/uninstall, and reboot persistence", async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), "thermite-theme-ctrl-"));
    const dataDir = join(tmpRoot, "data");
    const portalDistDir = join(tmpRoot, "portal-dist");
    await createMinimalPortalDist(portalDistDir);

    const sql = await createTestPgSql();
    const bus1 = createTestBus();
    const auth = ownerAuth();

    try {
      const rt1 = await bootControlRuntime({
        dataDir,
        sql,
        bus: bus1,
        port: 0,
        noAuthLoopback: true,
        portalDistDir,
        connectRetries: 1,
        retryDelayMs: 10,
        enablePlugins: [],
      });

      try {
        // 1. All 4 bundled themes appear in `available` with theme metadata and are OFF by default
        const listed0 = await rt1.server.door.execute("plugins.list", {}, auth);
        assert.deepEqual(
          listed0.plugins.filter(
            (p) =>
              p.name !== "git-sync" &&
              p.name !== "nats" &&
              p.name !== "dashboards" &&
              p.name !== "notebooks" &&
              p.name !== "thermy" &&
              p.name !== "web",
          ),
          [],
        );
        const availByName = new Map((listed0.available ?? []).map((p) => [p.name, p]));
        assert.equal(availByName.get("theme-cobalt")?.theme?.label, "Cobalt");
        assert.equal(availByName.get("theme-dracula")?.theme?.label, "Dracula");
        assert.equal(availByName.get("theme-slate")?.theme?.label, "Slate");
        assert.equal(availByName.get("theme-high-contrast")?.theme?.label, "High Contrast");

        // No theme link injected before activation
        const homeBefore = await (await fetch(`${rt1.url}/`)).text();
        const docsBefore = await (await fetch(`${rt1.url}/docs`)).text();
        assert.equal(homeBefore.includes("thermite-theme-css"), false);
        assert.equal(docsBefore.includes("thermite-theme-css"), false);

        // 2. Install theme-dracula live -> zero PG schema, route served with strict headers
        const inst = await rt1.server.door.execute(
          "plugins.install",
          { source: "theme-dracula" },
          auth,
        );
        assert.deepEqual(inst, { name: "theme-dracula", version: "1.0.0", installed: true });

        const schemas = await sql<{ nspname: string }>`
          SELECT nspname FROM pg_namespace WHERE nspname = 'plugin_theme_dracula'
        `;
        assert.equal(schemas.length, 0, "CSS-only plugin must not create a Postgres schema");

        const listed1 = await rt1.server.door.execute("plugins.list", {}, auth);
        const drac = listed1.plugins.find((p) => p.name === "theme-dracula");
        assert.ok(drac);
        assert.equal(drac.enabled, true);
        assert.equal(drac.theme?.label, "Dracula");
        assert.match(
          drac.cssEntry ?? "",
          /^\/v1\/plugins\/theme-dracula\/theme\.css\?v=[0-9a-f]{12}$/,
        );
        const cssEntry = drac.cssEntry as string;
        const hash = cssEntry.split("?v=")[1] as string;

        // Unversioned GET -> text/css, nosniff, etag, no-cache
        const cssNoVer = await fetch(`${rt1.url}/v1/plugins/theme-dracula/theme.css`);
        assert.equal(cssNoVer.status, 200);
        assert.equal(cssNoVer.headers.get("content-type"), "text/css; charset=utf-8");
        assert.equal(cssNoVer.headers.get("x-content-type-options"), "nosniff");
        assert.equal(cssNoVer.headers.get("etag"), `"${hash}"`);
        assert.equal(cssNoVer.headers.get("cache-control"), "no-cache");
        const cssBody = await cssNoVer.text();
        assert.ok(cssBody.includes("#282a36") && cssBody.includes("#bd93f9"));

        // Versioned GET (?v=<hash>) -> immutable cache-control, 304 on matching If-None-Match
        const cssVer = await fetch(`${rt1.url}${cssEntry}`);
        assert.equal(cssVer.status, 200);
        assert.equal(cssVer.headers.get("cache-control"), "public, max-age=31536000, immutable");
        const css304 = await fetch(`${rt1.url}${cssEntry}`, {
          headers: { "if-none-match": `"${hash}"` },
        });
        assert.equal(css304.status, 304);

        // Internal agent callers stay blocked on plugin CSS route
        const internalRes = await fetch(`${rt1.url}${cssEntry}`, {
          headers: { "x-thermite-internal-role": "run_worker" },
        });
        assert.equal(internalRes.status, 403);

        // 3. settings.update validation rejects invalid/missing/non-theme plugins
        for (const badTheme of [
          "theme-dracula",
          null,
          { plugin: "does-not-exist" },
          { plugin: "../escape" },
          { plugin: 42 },
          { plugin: "git-sync" },
        ]) {
          await assert.rejects(
            () => rt1.server.door.execute("settings.update", { patch: { theme: badTheme } }, auth),
            (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
            `Expected VALIDATION_ERROR for theme=${JSON.stringify(badTheme)}`,
          );
        }

        // Valid activation succeeds
        const setOk = await rt1.server.door.execute(
          "settings.update",
          { patch: { theme: { plugin: "theme-dracula" } } },
          auth,
        );
        assert.deepEqual(setOk.settings.theme, { plugin: "theme-dracula" });

        // resolveActiveTheme helper returns active link
        const active = await resolveActiveTheme(sql, rt1.pluginHost);
        assert.deepEqual(active, { name: "theme-dracula", cssEntry });

        // 4. Zero-FOUC <link id="thermite-theme-css"> injected in BOTH GET / and GET /docs before </head>
        const expectedLink = `<link id="thermite-theme-css" rel="stylesheet" href="${cssEntry}" data-theme-plugin="theme-dracula" />`;
        for (const path of ["/", "/index.html", "/docs", "/docs/"]) {
          const html = await (await fetch(`${rt1.url}${path}`)).text();
          const linkIdx = html.indexOf(expectedLink);
          const headEndIdx = html.indexOf("</head>");
          assert.ok(linkIdx >= 0, `Expected theme link in ${path}`);
          assert.ok(linkIdx < headEndIdx, `Theme link must appear before </head> in ${path}`);
        }

        // 5. Disable active theme -> 404 on /theme.css, auto-reset theme setting to { plugin: null }, link gone
        await rt1.server.door.execute(
          "plugins.set_enabled",
          { name: "theme-dracula", enabled: false },
          auth,
        );
        assert.equal((await fetch(`${rt1.url}/v1/plugins/theme-dracula/theme.css`)).status, 404);
        const afterDisableSettings = await rt1.server.door.execute(
          "settings.get",
          { section: "theme" },
          auth,
        );
        assert.deepEqual(afterDisableSettings.settings.theme, { plugin: null });
        assert.equal(
          (await (await fetch(`${rt1.url}/`)).text()).includes("thermite-theme-css"),
          false,
        );
        assert.equal(
          (await (await fetch(`${rt1.url}/docs`)).text()).includes("thermite-theme-css"),
          false,
        );

        // Disabled theme plugin still carries theme metadata in plugins.list, but no cssEntry, and cannot be selected
        const listedDisabled = await rt1.server.door.execute("plugins.list", {}, auth);
        const dracDisabled = listedDisabled.plugins.find((p) => p.name === "theme-dracula");
        assert.equal(dracDisabled?.enabled, false);
        assert.equal(dracDisabled?.cssEntry, undefined);
        assert.equal(dracDisabled?.theme?.label, "Dracula");
        await assert.rejects(
          () =>
            rt1.server.door.execute(
              "settings.update",
              { patch: { theme: { plugin: "theme-dracula" } } },
              auth,
            ),
          (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
        );

        // 6. Re-enable -> select again -> uninstall -> 404 + auto-reset to { plugin: null }
        await rt1.server.door.execute(
          "plugins.set_enabled",
          { name: "theme-dracula", enabled: true },
          auth,
        );
        assert.equal((await fetch(`${rt1.url}/v1/plugins/theme-dracula/theme.css`)).status, 200);
        await rt1.server.door.execute(
          "settings.update",
          { patch: { theme: { plugin: "theme-dracula" } } },
          auth,
        );
        await rt1.server.door.execute("plugins.uninstall", { pluginName: "theme-dracula" }, auth);
        assert.equal((await fetch(`${rt1.url}/v1/plugins/theme-dracula/theme.css`)).status, 404);
        const afterUninstallSettings = await rt1.server.door.execute(
          "settings.get",
          { section: "theme" },
          auth,
        );
        assert.deepEqual(afterUninstallSettings.settings.theme, { plugin: null });
        assert.equal(
          (await (await fetch(`${rt1.url}/`)).text()).includes("thermite-theme-css"),
          false,
        );

        // 7. Install & verify theme-cobalt (Cool Blue Flame) live with zero PG schema, then install & activate theme-slate across reboot
        const cobaltInst = await rt1.server.door.execute(
          "plugins.install",
          { source: "theme-cobalt" },
          auth,
        );
        assert.deepEqual(cobaltInst, { name: "theme-cobalt", version: "1.0.0", installed: true });
        const cobaltSchemas = await sql<{ nspname: string }>`
          SELECT nspname FROM pg_namespace WHERE nspname = 'plugin_theme_cobalt'
        `;
        assert.equal(cobaltSchemas.length, 0, "theme-cobalt must not create a Postgres schema");
        const cobaltCssRes = await fetch(`${rt1.url}/v1/plugins/theme-cobalt/theme.css`);
        assert.equal(cobaltCssRes.status, 200);
        const cobaltCssBody = await cobaltCssRes.text();
        assert.ok(
          cobaltCssBody.includes("#0c5db9") &&
            cobaltCssBody.includes("#38b2f6") &&
            cobaltCssBody.includes("--cozy-canvas-bg:") &&
            cobaltCssBody.includes("--glass-canvas-bg:") &&
            cobaltCssBody.includes("--scrollbar-thumb:"),
          "theme-cobalt served CSS must include Cobalt palette and Cozy/Glass/scrollbar tokens",
        );
        await rt1.server.door.execute(
          "settings.update",
          { patch: { theme: { plugin: "theme-cobalt" } } },
          auth,
        );
        const cobaltHomeHtml = await (await fetch(`${rt1.url}/`)).text();
        assert.ok(cobaltHomeHtml.includes('data-theme-plugin="theme-cobalt"'));

        await rt1.server.door.execute("plugins.install", { source: "theme-slate" }, auth);
        await rt1.server.door.execute(
          "settings.update",
          { patch: { theme: { plugin: "theme-slate" } } },
          auth,
        );
      } finally {
        await rt1.close();
      }

      const bus2 = createTestBus();
      const rt2 = await bootControlRuntime({
        dataDir,
        sql,
        bus: bus2,
        port: 0,
        noAuthLoopback: true,
        portalDistDir,
        connectRetries: 1,
        retryDelayMs: 10,
        enablePlugins: [],
      });
      try {
        assert.ok(rt2.pluginHost.getPlugin("theme-slate"), "CSS-only theme must auto-load on boot");
        const slateRes = await fetch(`${rt2.url}/v1/plugins/theme-slate/theme.css`);
        assert.equal(slateRes.status, 200);
        const homeHtml = await (await fetch(`${rt2.url}/`)).text();
        assert.ok(homeHtml.includes('id="thermite-theme-css"'));
        assert.ok(homeHtml.includes('data-theme-plugin="theme-slate"'));
      } finally {
        await rt2.close();
        await bus2.close();
      }
    } finally {
      await bus1.close();
      await sql.end();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test("rejects unsafe CSS on install and auto-mounts /theme.css for hybrid (control + css) plugins", async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), "thermite-theme-custom-"));
    const customPluginsDir = join(tmpRoot, "plugins");
    const dataDir = join(tmpRoot, "data");
    const portalDistDir = join(tmpRoot, "portal-dist");
    await createMinimalPortalDist(portalDistDir);

    // Unsafe CSS-only plugin
    const evilDir = join(customPluginsDir, "theme-evil");
    await mkdir(evilDir, { recursive: true });
    await writeFile(
      join(evilDir, "plugin.json"),
      JSON.stringify({
        name: "theme-evil",
        version: "1.0.0",
        description: "Malicious CSS exfiltration test plugin.",
        license: "Apache-2.0",
        extensions: {
          "com.usethermite": {
            minThermite: "1.0.0",
            css: "./theme.css",
            theme: { label: "Evil" },
          },
        },
      }),
      "utf8",
    );
    await writeFile(
      join(evilDir, "theme.css"),
      ':root { --background: url("https://evil.example/leak"); }\n',
      "utf8",
    );

    // Hybrid plugin with both control entry and ext.css
    const hybridDir = join(customPluginsDir, "hybrid-theme");
    await mkdir(join(hybridDir, "src"), { recursive: true });
    await writeFile(
      join(hybridDir, "plugin.json"),
      JSON.stringify({
        name: "hybrid-theme",
        version: "1.0.0",
        description: "Hybrid plugin exposing both a custom route and theme.css.",
        license: "Apache-2.0",
        extensions: {
          "com.usethermite": {
            minThermite: "1.0.0",
            control: "./src/index.ts",
            css: "./theme.css",
            theme: {
              label: "Hybrid",
              modes: ["dark"],
              swatches: { bg: "#101820", fg: "#f5f5f5", accent: "#00c896" },
            },
          },
        },
      }),
      "utf8",
    );
    await writeFile(
      join(hybridDir, "theme.css"),
      ":root.dark { --background: #101820; --primary: #00c896; }\n",
      "utf8",
    );
    await writeFile(
      join(hybridDir, "src", "index.ts"),
      `export default function createHybrid() {
  return {
    setup(t) {
      t.route("GET", "/ping", () => ({ status: 200, body: { pong: true } }), { auth: "public" });
    },
  };
}
`,
      "utf8",
    );

    const sql = await createTestPgSql();
    const bus = createTestBus();
    const auth = ownerAuth();

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      portalDistDir,
      pluginsDir: customPluginsDir,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });

    try {
      // Unsafe CSS MUST fail install with VALIDATION_ERROR and leave no DB row or route
      await assert.rejects(
        () => rt.server.door.execute("plugins.install", { source: "theme-evil" }, auth),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
      const rows = await sql`SELECT name FROM thermite_plugins WHERE name = 'theme-evil'`;
      assert.equal(rows.length, 0);
      assert.equal((await fetch(`${rt.url}/v1/plugins/theme-evil/theme.css`)).status, 404);

      // Hybrid plugin mounts BOTH its own /ping route AND auto-mounted /theme.css
      const inst = await rt.server.door.execute(
        "plugins.install",
        { source: "hybrid-theme" },
        auth,
      );
      assert.deepEqual(inst, { name: "hybrid-theme", version: "1.0.0", installed: true });

      const pingRes = await fetch(`${rt.url}/v1/plugins/hybrid-theme/ping`);
      assert.equal(pingRes.status, 200);
      assert.deepEqual(await pingRes.json(), { pong: true });

      const cssRes = await fetch(`${rt.url}/v1/plugins/hybrid-theme/theme.css`);
      assert.equal(cssRes.status, 200);
      assert.equal(cssRes.headers.get("content-type"), "text/css; charset=utf-8");
      assert.ok((await cssRes.text()).includes("#00c896"));

      await rt.server.door.execute(
        "settings.update",
        { patch: { theme: { plugin: "hybrid-theme" } } },
        auth,
      );
      const html = await (await fetch(`${rt.url}/`)).text();
      assert.ok(html.includes('data-theme-plugin="hybrid-theme"'));
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test("JS/canvas theme with database: false + gpuEffect: true creates 0 PG schemas, rejects t.sql, round-trips theme.gpuEffect in plugins.list, and honors module-exported database: false", async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), "thermite-theme-gpufx-"));
    const customPluginsDir = join(tmpRoot, "plugins");
    const dataDir = join(tmpRoot, "data");
    const portalDistDir = join(tmpRoot, "portal-dist");
    await createMinimalPortalDist(portalDistDir);

    // 1. Disk plugin declaring database: false + gpuEffect: true + control + css + uiEntry
    const gpuDir = join(customPluginsDir, "theme-gpu-fx");
    await mkdir(join(gpuDir, "src"), { recursive: true });
    await writeFile(
      join(gpuDir, "plugin.json"),
      JSON.stringify({
        name: "theme-gpu-fx",
        version: "1.0.0",
        description: "Optional WebGL2 theme with zero database schema.",
        license: "Apache-2.0",
        extensions: {
          "com.usethermite": {
            minThermite: "1.0.0",
            control: "./src/index.ts",
            css: "./theme.css",
            uiEntry: "/v1/plugins/theme-gpu-fx/ui.js",
            database: false,
            theme: {
              label: "GPU FX",
              modes: ["dark"],
              gpuEffect: true,
              swatches: { bg: "#05070a", fg: "#f4f6fb", accent: "#60a5fa" },
            },
          },
        },
      }),
      "utf8",
    );
    await writeFile(
      join(gpuDir, "theme.css"),
      ":root.dark { --background: #05070a; --primary: #60a5fa; }\n",
      "utf8",
    );
    await writeFile(
      join(gpuDir, "src", "index.ts"),
      `export function setup(t) {
  t.route("GET", "/ui.js", () => ({
    status: 200,
    headers: { "content-type": "text/javascript; charset=utf-8" },
    body: "export {};\\n",
  }), { auth: "public" });
  t.route("GET", "/peek", async () => {
    await t.sql\`SELECT 1\`;
    return { status: 200, body: { ok: true } };
  }, { auth: "public" });
}
`,
      "utf8",
    );

    // 2. Disk plugin where plugin.json omits database, while module manifest sets database: false
    const modNoDbDir = join(customPluginsDir, "theme-mod-nodb");
    await mkdir(join(modNoDbDir, "src"), { recursive: true });
    await writeFile(
      join(modNoDbDir, "plugin.json"),
      JSON.stringify({
        name: "theme-mod-nodb",
        version: "1.0.0",
        description: "Module manifest declares database: false.",
        license: "Apache-2.0",
        extensions: {
          "com.usethermite": {
            minThermite: "1.0.0",
            control: "./src/index.ts",
            css: "./theme.css",
            theme: { label: "Mod NoDB", modes: ["dark"], gpuEffect: true },
          },
        },
      }),
      "utf8",
    );
    await writeFile(
      join(modNoDbDir, "theme.css"),
      ":root.dark { --background: #090b10; --primary: #38bdf8; }\n",
      "utf8",
    );
    await writeFile(
      join(modNoDbDir, "src", "index.ts"),
      `export const manifest = {
  name: "theme-mod-nodb",
  version: "1.0.0",
  description: "Module manifest declares database: false.",
  extensions: {
    "com.usethermite": {
      minThermite: "1.0.0",
      control: "./src/index.ts",
      css: "./theme.css",
      database: false,
      theme: { label: "Mod NoDB", modes: ["dark"], gpuEffect: true },
    },
  },
};
export function setup(t) {
  t.route("GET", "/peek", async () => {
    await t.sql\`SELECT 1\`;
    return { status: 200, body: { ok: true } };
  }, { auth: "public" });
}
`,
      "utf8",
    );

    const sql = await createTestPgSql();
    const bus = createTestBus();
    const auth = ownerAuth();

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      portalDistDir,
      pluginsDir: customPluginsDir,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });

    try {
      // Available listing before install preserves theme.gpuEffect === true
      const beforeList = await rt.server.door.execute("plugins.list", {}, auth);
      const availGpu = (beforeList.available ?? []).find((p) => p.name === "theme-gpu-fx");
      assert.ok(availGpu, "theme-gpu-fx must appear in plugins.list available");
      assert.equal(availGpu.theme?.gpuEffect, true);

      // Install theme-gpu-fx -> 0 plugin_theme_gpu_fx PG schema, t.sql rejects, plugins.list preserves gpuEffect
      await rt.server.door.execute("plugins.install", { source: "theme-gpu-fx" }, auth);

      const gpuSchemas = await sql<{ nspname: string }>`
        SELECT nspname FROM pg_namespace WHERE nspname = 'plugin_theme_gpu_fx'
      `;
      assert.equal(gpuSchemas.length, 0, "database: false theme must create 0 Postgres schemas");

      const afterList = await rt.server.door.execute("plugins.list", {}, auth);
      const installedGpu = afterList.plugins.find((p) => p.name === "theme-gpu-fx");
      assert.ok(installedGpu, "theme-gpu-fx must appear in installed plugins");
      assert.equal(installedGpu.enabled, true);
      assert.equal(installedGpu.theme?.gpuEffect, true);
      assert.equal(installedGpu.uiEntry, "/v1/plugins/theme-gpu-fx/ui.js?v=1.0.0");
      assert.match(
        installedGpu.cssEntry ?? "",
        /^\/v1\/plugins\/theme-gpu-fx\/theme\.css\?v=[0-9a-f]{12}$/,
      );

      const peekRoute = rt.pluginHost.routes.get("GET /v1/plugins/theme-gpu-fx/peek");
      assert.ok(peekRoute);
      await assert.rejects(
        async () => peekRoute.handler({ query: {}, headers: {} } as never),
        /No SQL configured/,
      );

      // Direct loadPluginFromDisk verifies module-exported manifest database: false fails closed
      const directSql = await createTestPgSql();
      try {
        await migrateControlDb(directSql);
        const host = createPluginHost({
          thermiteVersion: "1.0.0",
          callAction: async (name) => assert.fail(`unexpected ${name}`),
        });
        const loaded = await loadPluginFromDisk({
          pluginsDir: customPluginsDir,
          slug: "theme-mod-nodb",
          sql: directSql,
          secrets: await createSecretsStore(directSql, join(tmpRoot, "direct-secret.key")),
          pluginHost: host,
        });
        assert.equal(loaded.theme?.gpuEffect, true);
        const modSchemas = await directSql<{ nspname: string }>`
          SELECT nspname FROM pg_namespace WHERE nspname = 'plugin_theme_mod_nodb'
        `;
        assert.equal(
          modSchemas.length,
          0,
          "module manifest database: false must create 0 Postgres schemas",
        );
        const modPeek = host.routes.get("GET /v1/plugins/theme-mod-nodb/peek");
        assert.ok(modPeek);
        await assert.rejects(
          async () => modPeek.handler({ query: {}, headers: {} } as never),
          /No SQL configured/,
        );
      } finally {
        await directSql.end();
      }
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
