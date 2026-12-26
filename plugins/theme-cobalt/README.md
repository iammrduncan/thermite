# Cobalt Theme

CSS-only Cool Blue Flame theme pack for Thermite Control featuring WCAG-verified oxy-cobalt primary accents, indigo working status indicators, and cool slate/obsidian surfaces across Light and Dark modes.

## Install & enable

Install and activate Cobalt with one click in **Setup › Appearance** (`#/setup/appearance`), or via the CLI:

```sh
thermite plugins install --source theme-cobalt --json
thermite plugins set-enabled theme-cobalt --enabled true --json
thermite settings update --patch '{"theme":{"plugin":"theme-cobalt"}}' --json
```

Revert to **Thermite (Default)** at any time in **Setup › Appearance** or by disabling/uninstalling `theme-cobalt` (Control automatically resets `settings.theme.plugin` to `null` while keeping your surface style and avatar). See [Manage plugins, surface styles, themes, and avatars](../../docs/how-to/manage-plugins-and-themes.md).

## Configuration & secrets

This theme pack requires no settings or secrets. Color mode (`System`, `Light`, `Dark`) and surface style (`Cozy`, `Glass`, `Crisp`) are controlled orthogonally in **Setup › Appearance**.

## Usage

Cobalt applies automatically across both the Control web app (`/`) and the embedded API & docs Portal (`/docs`) via server-injected `<link id="thermite-theme-css">` for zero flash on reload:

- **Light mode:** Oxy-cobalt primary accents (`#0c5db9` with `#ffffff` foreground, `#e8f3ff` tint), `#2589f5` mark, separated indigo `--working` status (`#4f46e5`), and cool slate neutrals.
- **Dark mode:** Bright oxy-cobalt primary accents (`#38b2f6` with `#08101c` foreground, `#112744` tint), separated indigo `--working` status (`#818cf8`), and cool obsidian neutrals (`#0b0f17` canvas, `#121926` cards).
- **Surface style harmony:** Provides matching Light and Dark tokens for Magnesium's `Cozy`, `Glass`, and `Crisp` surface styles.

## Security & isolation

- **Zero JavaScript & zero database tables:** Ships strictly declarative CSS custom properties with zero server code, zero PostgreSQL schemas, and zero runtime overhead when disabled.
- **Strict CSS sanitization:** Control validates and sanitizes `theme.css` on load (token-only custom properties, `<= 64 KiB`, zero external `url()` or `@import` fetches, zero arbitrary selectors) and serves it with `nosniff` and content-hashed caching.
