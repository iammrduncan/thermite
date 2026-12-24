# `theme-high-contrast`

CSS-only WCAG AAA high-contrast theme plugin (`theme-high-contrast`) for Thermite with pure black/white surfaces, crisp borders, high-visibility semantic colors, and locked opaque rendering across Light and Dark modes.

## What it provides

- **Manifest ([`plugin.json`](./plugin.json)):** `name: "theme-high-contrast"`, `version: "1.0.0"`, `license: "Apache-2.0"`, `minThermite: "1.0.0"`, `css: "./theme.css"` (zero JS, zero Postgres schemas, zero idle cost when disabled).
- **Palette & Accessibility ([`theme.css`](./theme.css)):**
  - **Light:** pure `--background` / `--card` `#ffffff` with `#000000` foreground, `--border` `#595959`, `--primary` / `--working` `#003cb3`, `--brand-accent` `#8c2600`, `--good` `#005c22`, and `--wrong` `#a30000`.
  - **Dark (`@media (prefers-color-scheme: dark)` and `:root.dark`):** pure `--background` `#000000` and `--card` `#0f0f0f` with `#ffffff` foreground, `--border` `#8a8a8a`, `--primary` `#ff9d2e`, `--ring` `#ffd166`, `--good` `#63ff95`, and `--working` `#7cc4ff`.
  - **Opaque AAA surface lock & thicker icons:** overrides `--glass-blur: 0px`, `--glass-sheen: none`, and opaque `--glass-*` / `--cozy-*` tokens so AAA contrast holds even when Magnesium's Glass surface style is selected, and sets `.lucide { stroke-width: 2; }` for higher icon legibility.

## Usage

Install and apply from **Setup › Appearance** in Thermite Control, or via the CLI:

```sh
thermite plugins install --source theme-high-contrast
thermite settings update --patch '{"theme":{"plugin":"theme-high-contrast"}}'
```

## Validation

All CSS declarations pass `@thermite/core`'s token-only `validateAndSanitizeThemeCss` validator with zero external URLs, `@import` rules, or arbitrary selectors:

```sh
node scripts/test.mjs packages/core/tests/theme-css.test.ts packages/control/tests/theme-plugins.test.ts
```
