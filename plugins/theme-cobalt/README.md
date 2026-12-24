# `theme-cobalt`

CSS-only Cool Blue Flame theme plugin (`theme-cobalt`) for Thermite with WCAG-verified oxy-cobalt primary accents, indigo `--working` separation, and subtle cool slate/obsidian neutrals across Light and Dark modes.

## What it provides

- **Manifest ([`plugin.json`](./plugin.json)):** `name: "theme-cobalt"`, `version: "1.0.0"`, `license: "Apache-2.0"`, `minThermite: "1.0.0"`, `css: "./theme.css"` (zero JS, zero Postgres schemas, zero idle cost when disabled).
- **Palette ([`theme.css`](./theme.css)):**
  - **Light:** `--primary` / `--sidebar-primary` / `--brand-accent` / `--ring` `#0c5db9` (`#ffffff` foreground), `--brand-accent-tint` `#e8f3ff`, `--brand-mark` `#2589f5`, separated `--working` indigo `#4f46e5` (`#eef0ff` tint), and subtle cool slate neutrals.
  - **Dark (`@media (prefers-color-scheme: dark)` and `:root.dark`):** `--primary` / `--sidebar-primary` `#38b2f6` (`#08101c` foreground), `--brand-accent` / `--ring` `#5cb8ff`, `--brand-accent-tint` `#112744`, `--brand-mark` `#38bdf8`, separated `--working` indigo `#818cf8` (`#1c1e42` tint), and cool obsidian neutrals.
  - **Surface style harmonization:** defines matching Light and Dark `--cozy-canvas-bg`, `--cozy-card`, `--cozy-sidebar`, `--cozy-surface-header`, `--glass-canvas-bg`, and `--scrollbar-thumb*` custom properties so the palette composes cleanly across Magnesium's Crisp, Cozy, and Glass surface styles.

## Usage

Install and apply from **Setup › Appearance** in Thermite Control, or via the CLI:

```sh
thermite plugins install --source theme-cobalt
thermite settings update --patch '{"theme":{"plugin":"theme-cobalt"}}'
```

## Validation

All CSS declarations pass `@thermite/core`'s token-only `validateAndSanitizeThemeCss` validator with zero external URLs, `@import` rules, or arbitrary selectors:

```sh
node scripts/test.mjs packages/core/tests/theme-css.test.ts packages/control/tests/theme-plugins.test.ts
```
