# High-Contrast Theme

CSS-only WCAG AAA high-contrast theme pack for Thermite Control with pure black and white surfaces, crisp high-contrast borders, high-visibility semantic status colors, thicker icon strokes, and locked opaque rendering.

## Install & enable

Install and activate High Contrast with one click in **Setup › Appearance** (`#/setup/appearance`), or via the CLI:

```sh
thermite plugins install --source theme-high-contrast --json
thermite plugins set-enabled theme-high-contrast --enabled true --json
thermite settings update --patch '{"theme":{"plugin":"theme-high-contrast"}}' --json
```

Revert to **Thermite (Default)** at any time in **Setup › Appearance** or by disabling/uninstalling `theme-high-contrast` (Control automatically resets `settings.theme.plugin` to `null` while keeping your surface style and avatar). See [Manage plugins, surface styles, themes, and avatars](../../docs/how-to/manage-plugins-and-themes.md).

## Configuration & secrets

This theme pack requires no settings or secrets. Color mode (`System`, `Light`, `Dark`) and surface style (`Cozy`, `Glass`, `Crisp`) are controlled in **Setup › Appearance**; High Contrast intentionally overrides translucent Glass blur to opaque surfaces so AAA contrast holds under every surface setting.

## Usage

High Contrast applies automatically across both the Control web app (`/`) and the embedded API & docs Portal (`/docs`) via server-injected `<link id="thermite-theme-css">` for zero flash on reload:

- **Light mode:** Pure `#ffffff` canvas and cards with `#000000` foreground, `#595959` hairlines, `#003cb3` primary/working accents, `#8c2600` brand accent, `#005c22` good status, and `#a30000` error status.
- **Dark mode:** Pure `#000000` canvas and `#0f0f0f` cards with `#ffffff` foreground, `#8a8a8a` hairlines, `#ff9d2e` primary accents, `#ffd166` focus ring, `#63ff95` good status, and `#7cc4ff` working status.
- **AAA accessibility lock:** Sets `--glass-blur: 0px`, opaque `--glass-*` / `--cozy-*` tokens, and thicker `.lucide` icon strokes (`stroke-width: 2`) for legibility.

## Security & isolation

- **Zero JavaScript & zero database tables:** Ships strictly declarative CSS custom properties with zero server code, zero PostgreSQL schemas, and zero runtime overhead when disabled.
- **Strict CSS sanitization:** Control validates and sanitizes `theme.css` on load (token-only custom properties, `<= 64 KiB`, zero external `url()` or `@import` fetches, zero arbitrary selectors) and serves it with `nosniff` and content-hashed caching.
