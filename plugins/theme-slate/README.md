# `theme-slate`

CSS-only neutral blue-slate theme plugin (`theme-slate`) for Thermite with cool slate surfaces and crisp indigo accents across Light and Dark modes.

## What it provides

- **Manifest ([`plugin.json`](./plugin.json)):** `name: "theme-slate"`, `version: "1.0.0"`, `license: "Apache-2.0"`, `minThermite: "1.0.0"`, `css: "./theme.css"` (zero JS, zero Postgres schemas, zero idle cost when disabled).
- **Palette ([`theme.css`](./theme.css)):**
  - **Light:** cool `--background` `#f8fafc`, `--sidebar` `#f1f5f9`, `#ffffff` cards, `--foreground` `#0f172a`, `--primary` / `--brand-accent` / `--ring` `#4338ca` (`#ffffff` foreground), `--brand-mark` `#4f46e5`, and `--working` `#1d4ed8`.
  - **Dark (`@media (prefers-color-scheme: dark)` and `:root.dark`):** deep slate `--background` `#0b1120`, `--sidebar` `#0f172a`, `--card` `#162033`, `--primary` / `--brand-accent` / `--ring` `#818cf8` (`#0b1120` foreground), `--brand-mark` `#6366f1`, and `--working` `#60a5fa`.
  - **Surface style harmonization:** defines matching Light and Dark `--cozy-canvas-bg`, `--cozy-card`, `--cozy-sidebar`, `--cozy-surface-header`, `--glass-canvas-bg`, and `--scrollbar-thumb*` custom properties so the palette composes cleanly across Magnesium's Crisp, Cozy, and Glass surface styles.

## Usage

Install and apply from **Setup › Appearance** in Thermite Control, or via the CLI:

```sh
thermite plugins install --source theme-slate
thermite settings update --patch '{"theme":{"plugin":"theme-slate"}}'
```

## Validation

All CSS declarations pass `@thermite/core`'s token-only `validateAndSanitizeThemeCss` validator with zero external URLs, `@import` rules, or arbitrary selectors:

```sh
node scripts/test.mjs packages/core/tests/theme-css.test.ts packages/control/tests/theme-plugins.test.ts
```
