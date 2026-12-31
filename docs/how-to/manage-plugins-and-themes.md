---
title: Manage plugins, surface styles, themes, and avatars
description: Install and toggle plugins, switch Magnesium surface styles (Cozy, Glass, Crisp), apply bundled CSS-only theme packs or optional canvas/GPU themes, and customize Thermy's avatar.
diataxis: how-to
---

Use **Setup › Plugins** and **Setup › Appearance** to enable optional Control/runner extensions, switch Magnesium surface materiality, install bundled CSS-only theme packs (or optional third-party canvas/GPU themes), and customize Thermy's avatar without restarting Control or editing code.

**Prerequisites:** A running Control instance and an owner session (or a `PolicyGrant` token with `plugins:manage` for plugin CLI commands, or `settings:write` for workspace theme defaults).

## Install, enable, or disable plugins

Open **Setup › Plugins** (`#/setup/plugins`). The page separates **Installed plugins** (showing Enable/Disable toggles, Uninstall, and a `Default` badge for plugins enabled via `THERMITE_ENABLE_PLUGINS`) from **Available bundled plugins** discovered from `THERMITE_PLUGINS_DIR` (`plugins/`).

1. Under **Available bundled plugins**, review a plugin's description, required slots, and tier badge.
   - Open-source plugins offer a **Install** button directly.
   - Commercial Pro and Enterprise catalog entries display **Pro** or **Enterprise** badges (see [Open-core and plugins](../explanation/open-core-and-plugins.md)).
2. Click **Install**, then toggle the plugin **Enabled** once ready.
3. To disable an active plugin with zero leftover runtime overhead, toggle it **Disabled** (or click **Uninstall** to remove its installation record).

> Note: Enabling or disabling an optional plugin hot-syncs Thermy's live tool catalog immediately without restarting Control (read-only actions auto-expose; mutating actions require explicit `ActionDef.thermy.exposed: true` opt-in; see [Use Thermy and Pages](use-thermy-and-pages.md)). Enabling a runner artifact provider plugin automatically recommends it for newly joined runners while keeping existing machines explicit per-machine toggles in **Compute › Machine Detail** (`thermite machines set-artifact-plugins`; see [Configure runtimes and artifacts](configure-runtimes-and-artifacts.md)).

You can inspect and manage plugins from the CLI:

```sh
# List installed plugins and enabled state
thermite plugins list --json

# Install a bundled or local plugin and enable it
thermite plugins install --source ./plugins/theme-cobalt --json
thermite plugins set-enabled --name theme-cobalt --enabled true --json

# Discover and invoke actions registered by enabled plugins
thermite plugin list
```

Unknown plugin sources are rejected by `plugins.install` rather than creating placeholder records. Disabled plugins load zero processes, zero timers, zero database tables, and zero UI bundle bytes.

<picture>
  <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="../assets/screenshots/setup-plugins-dark-mobile.webp" />
  <source media="(max-width: 640px)" srcset="../assets/screenshots/setup-plugins-light-mobile.webp" />
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/setup-plugins-dark.webp" />
  <img src="../assets/screenshots/setup-plugins-light.webp" alt="Setup Plugins tab listing installed Core and Default plugins with Enable, Disable, and Uninstall controls plus source installer" />
</picture>

## Switch color mode and Magnesium surface style

Open **Setup › Appearance** (`#/setup/appearance`) — or select **Manage themes** from your profile menu.

1. **Color mode (`System | Light | Dark`):** Saved per browser in `localStorage["thermite-theme"]` and shared across both `/` and `/docs`.
2. **Surface Style (`Cozy` · `Glass` · `Crisp`):** Built into `@iammrduncan/magnesium` and persisted in `settings.theme.surface` (pre-paint cached in `localStorage["thermite-theme-surface"]` across `/` and `/docs` to prevent flash on reload):
   - **`Cozy` (default):** Alabaster Light / lifted charcoal-slate Dark canvas with elevated cards and softer corners.
   - **`Glass`:** Translucent frosted panes over an atmospheric backdrop (automatically falls back to opaque surfaces under `prefers-reduced-transparency: reduce` or unsupported browsers).
   - **`Crisp`:** Flat `1px`-hairline surfaces with tight `4px / 6px / 8px` geometry.

Surface styles are orthogonal to color themes: every bundled CSS theme harmonizes across `Cozy`, `Glass`, and `Crisp`.

## Apply a CSS-only theme pack

Thermite ships **Thermite (Default)** (warm flame accents paired with Blue Flame Thermy) plus four optional CSS-only theme packs (disabled by default):

- `theme-cobalt` — cool oxy-cobalt palette with separated indigo working status.
- `theme-dracula` — Dracula Dark and Alucard Light palette.
- `theme-slate` — neutral cool blue-slate Light and Dark palette.
- `theme-high-contrast` — WCAG AAA high-contrast tokens (intentionally locks opaque surfaces even when `Glass` is selected).

A theme can also run JavaScript in your browser to draw behind the app. **Setup › Appearance** marks such a theme **Canvas / GPU effect**. The effect uses the GPU of the machine showing the page: pick another theme while a run measures on that same machine. None of the bundled themes do this.

To activate a bundled theme:

1. In **Setup › Appearance**, locate the theme card and click **Install & apply** (or **Apply** if already installed).
2. Control validates and sanitizes the plugin's `theme.css` on load (token-only CSS custom properties, `<= 64 KiB`, zero external `url()` or `@import` fetches) and injects `<link id="thermite-theme-css">` server-side into `/` and `/docs` for zero-FOUC cold loads.
3. To revert to **Thermite (Default)**, select it in **Setup › Appearance**. If you disable or uninstall the currently active theme plugin, Control automatically resets `settings.theme.plugin` to `null` while preserving your chosen `surface` style and `avatar`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/setup-appearance-dark.webp" />
  <img src="../assets/screenshots/setup-appearance-light.webp" alt="Setup Appearance tab showing Color mode, Magnesium Cozy, Glass, and Crisp surface styles, and active Cobalt CSS theme pack alongside bundled themes" />
</picture>

## Customize Thermy's avatar (Avatar Studio)

In **Setup › Appearance**, use the embedded **Avatar Studio** (`<LookEditor />` from `@iammrduncan/magnesium/avatars`) to customize Thermy's cursor-following avatar across SVG shapes, OKLCH palette colors, moods, and accessories:

1. Pick a shape, color, mood, and optional accessory and preview the live avatar.
2. Click **Save** to persist your choice to `settings.theme.avatar`. The sidebar mark, login screen, and empty states update immediately.
3. Click **Reset to default** at any time to restore **Blue Flame Thermy**.

## Verify it worked

- Reload both `/` and `/docs` in Light and Dark mode and confirm the chosen surface style and theme apply before first paint with zero unstyled flash.
- Run `thermite plugins list --json` and verify the expected plugins show `"enabled": true`.
- Check `/v1/catalog.json` (or run `thermite plugin list`) to verify newly enabled plugin actions are discoverable.

To build your own plugin or 2-file CSS theme pack, continue to [Author a plugin](author-a-plugin.md) and the [Plugin API and UI slots reference](../reference/plugin-api-and-slots.md).
