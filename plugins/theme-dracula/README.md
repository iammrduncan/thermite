# `theme-dracula`

CSS-only Dracula dark and Alucard light theme plugin (`theme-dracula`) for Thermite built on the MIT Dracula color palette across Light and Dark modes.

## What it provides

- **Manifest ([`plugin.json`](./plugin.json)):** `name: "theme-dracula"`, `version: "1.0.0"`, `license: "MIT"`, `minThermite: "1.0.0"`, `css: "./theme.css"` (zero JS, zero Postgres schemas, zero idle cost when disabled).
- **Palette ([`theme.css`](./theme.css)):**
  - **Light (Alucard):** warm parchment `--background` `#fffbeb` with `#ffffff` cards, `--primary` / `--sidebar-primary` / `--brand-mark` `#644ac9` (`#ffffff` foreground), `--brand-accent` `#a3144d` (`#fce7f0` tint), and `--working` `#036a96`.
  - **Dark (`@media (prefers-color-scheme: dark)` and `:root.dark`):** Dracula `--background` `#282a36`, `--card` `#2f3241`, `--sidebar` `#21222c`, `--primary` / `--brand-mark` `#bd93f9` (`#282a36` foreground), `--brand-accent` `#ff79c6`, `--good` `#50fa7b`, and `--working` `#8be9fd`.
  - **Surface style harmonization:** defines matching Light and Dark `--cozy-canvas-bg`, `--cozy-card`, `--cozy-sidebar`, `--cozy-surface-header`, `--glass-canvas-bg`, and `--scrollbar-thumb*` custom properties so the palette composes cleanly across Magnesium's Crisp, Cozy, and Glass surface styles.

## Usage

Install and apply from **Setup › Appearance** in Thermite Control, or via the CLI:

```sh
thermite plugins install --source theme-dracula
thermite settings update --patch '{"theme":{"plugin":"theme-dracula"}}'
```

## Validation

All CSS declarations pass `@thermite/core`'s token-only `validateAndSanitizeThemeCss` validator with zero external URLs, `@import` rules, or arbitrary selectors:

```sh
node scripts/test.mjs packages/core/tests/theme-css.test.ts packages/control/tests/theme-plugins.test.ts
```
