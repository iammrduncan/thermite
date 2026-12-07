import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as ApiMod from "../src/app/api.ts";
import type * as SetupMod from "../src/app/SetupView.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");

const COLORED_LEFT_BORDER_RE =
  /\bborder-[ls]-(?:[24]|needs|wrong|good|working|destructive|primary|brand-accent|idle|input|edge)\b/;
const INTERNAL_REPO_PATH_RE =
  /scripts\/generate-registries|docs\/_site|\.github\/workflows|packages\/(?:core|control|ui)/i;

describe("Wave 5B UI: Setup › System › System Registries", () => {
  let vite: ViteDevServer;
  let apiMod: typeof ApiMod;
  let setupMod: typeof SetupMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    apiMod = (await vite.ssrLoadModule("/src/app/api.ts")) as typeof ApiMod;
    setupMod = (await vite.ssrLoadModule("/src/app/SetupView.tsx")) as typeof SetupMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("re-exports registry helpers/constants and settings actions from api.ts", () => {
    assert.deepEqual(apiMod.SYSTEM_REGISTRY_KEYS, ["templates", "plugins", "updates"]);
    assert.equal(
      apiMod.DEFAULT_SYSTEM_REGISTRIES.templates,
      "https://usethermite.com/examples/registry.json",
    );
    assert.equal(
      apiMod.DEFAULT_SYSTEM_REGISTRIES.plugins,
      "https://usethermite.com/plugins/registry.json",
    );
    assert.equal(apiMod.DEFAULT_SYSTEM_REGISTRIES.updates, "https://usethermite.com/releases.json");

    const resolved = apiMod.resolveSystemRegistriesSettings();
    assert.equal(apiMod.countActiveSystemRegistries(resolved), 3);
    assert.equal(apiMod.isSystemRegistryActive(resolved, "templates"), true);
    assert.equal(apiMod.isValidRegistryUrl("https://mirror.example.com/registry.json"), true);
    assert.equal(apiMod.isValidRegistryUrl("https://user:pass@mirror.example.com/r.json"), false);
    assert.equal(typeof apiMod.getSettings, "function");
    assert.equal(typeof apiMod.updateSettings, "function");
  });

  it("renders default online state (Online · 3/3 active), Magnesium switches, and collapsed Edit custom URLs", () => {
    const settings = apiMod.resolveSystemRegistriesSettings();
    const html = renderToStaticMarkup(
      createElement(setupMod.SystemRegistriesCard, {
        settings,
        onSave: () => {},
      }),
    );

    assert.match(html, /data-testid="system-registries-card"/);
    assert.match(html, /<form[^>]*\bnovalidate=""/i);
    assert.match(html, /System Registries/);
    assert.match(html, /Online · 3\/3 active/);
    assert.match(html, /Fully offline mode \(disable all external registry checks\)/);
    assert.match(
      html,
      /Stops all outbound template, plugin, and update fetches\. Thermite uses only locally bundled templates and installed plugins\./,
    );

    // 3 registry rows with calm fallback subtitles
    assert.match(html, /data-testid="system-registry-row-templates"/);
    assert.match(html, />Templates</);
    assert.match(html, /Bundled examples\/ fallback/);
    assert.match(html, /data-testid="system-registry-row-plugins"/);
    assert.match(html, />Plugins</);
    assert.match(html, /Local installed plugins\//);
    assert.match(html, /data-testid="system-registry-row-updates"/);
    assert.match(html, />Updates</);
    assert.match(html, /Release version check/);

    // Magnesium Switch primitives (master + 3 per-registry = 4 switches)
    const switchMatches = html.match(/data-slot="switch"/g) ?? [];
    assert.equal(switchMatches.length, 4, "Expected 4 Magnesium Switch controls");
    assert.match(
      html,
      /data-testid="system-registries-offline-switch"[^>]*aria-checked="false"|aria-checked="false"[^>]*data-testid="system-registries-offline-switch"/,
    );

    // Simple-first: Edit custom URLs collapsed by default; zero Custom mirror pills when default
    assert.match(
      html,
      /data-testid="system-registries-edit-urls-btn"[^>]*aria-expanded="false"[^>]*>Edit custom URLs</,
    );
    assert.doesNotMatch(html, /data-testid="system-registry-url-input-/);
    assert.doesNotMatch(html, /data-testid="system-registry-reset-/);
    assert.doesNotMatch(html, /Custom mirror/);

    // Strict Magnesium & public hygiene invariants
    assert.doesNotMatch(html, COLORED_LEFT_BORDER_RE);
    assert.doesNotMatch(html, /<input(?![^>]*aria-hidden="true")[^>]*type="checkbox"/);
    assert.doesNotMatch(html, /<select\b/);
    assert.doesNotMatch(html, INTERNAL_REPO_PATH_RE);
    const setupSrc = readFileSync(resolve(UI_ROOT, "src/app/SetupView.tsx"), "utf8");
    const regCardSrc = setupSrc.slice(setupSrc.indexOf("export function SystemRegistriesCard"));
    assert.doesNotMatch(regCardSrc, /<input[^>]*type=["']checkbox["']/);
    assert.doesNotMatch(regCardSrc, /<select\b/);
    assert.doesNotMatch(regCardSrc, COLORED_LEFT_BORDER_RE);
    assert.doesNotMatch(regCardSrc, INTERNAL_REPO_PATH_RE);
  });

  it("renders Offline · local only state and disables per-registry switches when offlineMode is enabled", () => {
    const settings = apiMod.resolveSystemRegistriesSettings({ offlineMode: true });
    const html = renderToStaticMarkup(
      createElement(setupMod.SystemRegistriesCard, {
        settings,
        notice: "Fully offline mode enabled. All external registry checks are paused.",
        onSave: () => {},
      }),
    );

    assert.match(html, /Offline · local only/);
    assert.doesNotMatch(html, /Online ·/);
    assert.match(
      html,
      /data-testid="system-registries-offline-switch"[^>]*aria-checked="true"|aria-checked="true"[^>]*data-testid="system-registries-offline-switch"/,
    );
    for (const key of apiMod.SYSTEM_REGISTRY_KEYS) {
      const switchTag = html.match(
        new RegExp(`<button[^>]*data-testid="system-registry-switch-${key}"[^>]*>`),
      )?.[0];
      assert.ok(switchTag, `Expected switch for ${key}`);
      assert.match(switchTag, /aria-checked="false"/);
      assert.match(switchTag, /\bdisabled=""/);
    }
    assert.match(html, /data-testid="system-registries-notice"/);
    assert.match(html, /data-slot="callout"[^>]*data-tone="good"/);
    assert.doesNotMatch(html, COLORED_LEFT_BORDER_RE);
    assert.doesNotMatch(html, INTERNAL_REPO_PATH_RE);
  });

  it("renders expanded Edit custom URLs with >= 16px mobile inputs, Custom mirror pill, Reset buttons, and error callout", () => {
    const customUrl = "https://mirror.example.com/examples/registry.json";
    const settings = apiMod.resolveSystemRegistriesSettings({
      offlineMode: false,
      templates: { enabled: true, url: customUrl },
      plugins: { enabled: true },
      updates: { enabled: false },
    });

    const html = renderToStaticMarkup(
      createElement(setupMod.SystemRegistriesCard, {
        settings,
        initialEditUrls: true,
        error: "Overriding registries.templates.url with a custom URL is blocked via web pairing.",
        onSave: () => {},
      }),
    );

    assert.match(html, /Online · 2\/3 active/);
    assert.match(
      html,
      /data-testid="system-registries-edit-urls-btn"[^>]*aria-expanded="true"[^>]*>Hide custom URLs</,
    );

    // Custom mirror pill appears ONLY on templates (not plugins or updates)
    assert.match(html, /data-testid="system-registry-custom-pill-templates"[^>]*>Custom mirror</);
    assert.doesNotMatch(html, /data-testid="system-registry-custom-pill-plugins"/);
    assert.doesNotMatch(html, /data-testid="system-registry-custom-pill-updates"/);

    // Expanded Source URL inputs + >= 16px mobile sizing (`text-base sm:text-xs`) + Reset buttons
    assert.match(html, /Source URL \(override with mirror \/ local\)/);
    for (const key of apiMod.SYSTEM_REGISTRY_KEYS) {
      const inputTag = html.match(
        new RegExp(`<input[^>]*data-testid="system-registry-url-input-${key}"[^>]*>`),
      )?.[0];
      assert.ok(inputTag, `Expected URL input for ${key}`);
      assert.match(inputTag, /\btext-base\b/, `Input for ${key} must be >= 16px on mobile`);
      assert.match(inputTag, /\bsm:text-xs\b/);
      assert.match(inputTag, /\bmd:text-xs\b/);

      const resetBtn = html.match(
        new RegExp(`<button[^>]*data-testid="system-registry-reset-${key}"[^>]*>Reset</button>`),
      )?.[0];
      assert.ok(resetBtn, `Expected Reset button for ${key}`);
      if (key === "templates") {
        assert.doesNotMatch(resetBtn, /\bdisabled=""/, "Customized row Reset must be enabled");
      } else {
        assert.match(resetBtn, /\bdisabled=""/, `Default row ${key} Reset should be disabled`);
      }
    }

    assert.match(html, /value="https:\/\/mirror\.example\.com\/examples\/registry\.json"/);
    assert.match(html, /data-testid="system-registries-save-urls-btn"/);

    // Flat 1px M.Callout error banner (zero colored left border)
    assert.match(html, /data-testid="system-registries-error"/);
    assert.match(html, /role="alert"[^>]*data-slot="callout"[^>]*data-tone="wrong"/);
    assert.doesNotMatch(html, COLORED_LEFT_BORDER_RE);
    assert.doesNotMatch(html, INTERNAL_REPO_PATH_RE);
  });
});
